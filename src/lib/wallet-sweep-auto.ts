import type { AuditInput } from "./audit-model";
import {
  liveSignature,
  operationNeverSigned,
  operationTerminal,
} from "./operation-state";
import type { NotificationEvent } from "./notify";
import { isProtectiveExit } from "./position-exit-policy";
import {
  classifySaleFailure,
  doubtsMayClimb,
  PROTECTIVE_DOUBTFUL_TO_CLIMB,
  protectiveLadder,
  protectiveStep,
} from "./protective-sale";
import { SOL } from "./tokens";
import { tokenWorlds } from "./token-worlds";
import type {
  FeesAboveRule,
  JupiterOrigin,
  Operation,
  OperationInput,
  PositionExitRule,
  RangeFollowRule,
} from "./types";
import {
  atomicToDecimal,
  autoLockedMints,
  prepareSweep,
  quotedEntry,
  SWEEP_PAUSED_ZAP_REASON,
  SWEEP_FEES_REASON,
  SWEEP_KEPT_TEXT,
  SWEEP_PROTECTED_MINTS,
  SWEEP_STOPPED_HOLD_MS,
  sweepFloorLamports,
  sweepFloorSol,
  sweepInterrupted,
  sweepLeftovers,
  sweepLocks,
  sweepQuotaText,
  waitSweepRoom,
  withDollarTokens,
  type SweepUsage,
  type SweepHolding,
  type SweepQuoteResult,
} from "./wallet-sweep";
import { logSwallowed } from "./diagnostic-log";

export const AUTO_SWEEP_STATE_KIND = "wallet-sweep-auto";
/** How often the service looks at the clock (the passes follow the owner's
 * interval). */
export const AUTO_SWEEP_TICK_MS = 30_000;
/** Price-impact limit of the first step: the manual sweep's. */
export const AUTO_SWEEP_MAX_IMPACT_BPS = 300;
/** A token without a route is asked again after 2, 4, 8… intervals, up to
 * this. */
export const AUTO_SWEEP_NO_ROUTE_MAX_MS = 6 * 60 * 60_000;
/** A balance last seen longer ago than this many intervals was not seen "in
 * the pass before" (the engine was down, the sweep was off): it starts over. */
export const AUTO_SWEEP_SEEN_INTERVALS = 3;
/** Timer slack: a pass that runs a little early still counts as a whole
 * interval later. */
export const AUTO_SWEEP_SLACK_MS = 5_000;
/** How long one sale is waited for before the pass goes on without it (the
 * sale stays in flight; the next pass reports it). */
export const AUTO_SWEEP_SALE_WAIT_MS = 120_000;
/** A sale that neither settled nor has a signature able to land after this
 * long no longer holds the next passes (its token stays in use while its
 * record says it is executing). */
export const AUTO_SWEEP_STUCK_MS = 30 * 60_000;
/** A sale that fails for a reason that is not the market is tried again
 * after 1, 2, 4… intervals, up to this. */
export const AUTO_SWEEP_FAILURE_MAX_MS = 6 * 60 * 60_000;
/** A token kept this many passes in a row for the same reason nothing here
 * solves is told to the owner (an hour, at the default interval). */
export const AUTO_SWEEP_STUCK_PASSES = 6;
/** At most one notice per token and reason in this window. */
export const AUTO_SWEEP_STUCK_NOTICE_MS = 24 * 60 * 60_000;
/** Passes in a row that failed as a whole before the owner is told. */
export const AUTO_SWEEP_FAILED_PASSES = 3;
/** A pass due that the owner's unreadable 🔒 list keeps from running is
 * told after this long (a read that fails once is not news)… */
export const AUTO_SWEEP_LIST_TELL_MS = 5 * 60_000;
export const AUTO_SWEEP_LIST_NOTICE_MS = 60 * 60_000;
export const AUTO_SWEEP_VALUE_FLOOR_PERCENT = 50;
export const AUTO_SWEEP_VALUE_LOCK_LAMPORTS = 50_000_000n;
/** A sale that paid this much less than its quote, or than the token's
 * estimated value, is a warning. */
export const AUTO_SWEEP_SHORTFALL_ALERT_BPS = 500;
const QUOTE_PACE_MS = 1000;
/** The Jupiter gate's refusal to take from the protective share
 * (jupiter-budget.ts: JupiterQuotaError), in its own words. */
const SWEEP_GATE_HELD =
  /a cota livre agora fica guardada para as vendas de proteção/;
/** Jupiter's own refusal for quota (429), as the quote and the plan say it. */
const SWEEP_REFUSED_429 = /Limite de consultas da Jupiter|HTTP 429/;
/** Why a pass left the rest: the owner's "Vender tudo para SOL" asked. */
export const AUTO_SWEEP_YIELD_REASON =
  "a varredura manual pediu a vez; o resto fica para ela ou para a próxima passada";
/** Longest a pass waits for room in the Jupiter quota before one step (a
 * quote, or a sale's order): a minute, the widest bucket a plan reports. */
export const AUTO_SWEEP_ROOM_WAIT_MS = 60_000;
const SALE_PACE_MS = 2500;
const POLL_MS = 1500;

export type AutoSweepSeen = {
  /** The amount that has been in the wallet since `since` (atomic). */
  amount: string;
  since: number;
  /** The last pass that saw it. */
  at: number;
  /** What arrived on top of it: the balance first seen at `since`, waiting
   * for its own interval. Without it a part that never sells (dust, no
   * route) would hold the record, and what arrived would wait for ever. */
  pending?: { amount: string; since: number };
};
/** One balance at a pass: the record to keep and, when part of it has sat
 * in the wallet for a whole interval, how much of it may be sold. */
export function settledBalance(
  record: AutoSweepSeen | undefined,
  amountAtomic: string,
  now: number,
  intervalMs: number,
): { seen: AutoSweepSeen; sellAtomic?: string } {
  const fresh = { seen: { amount: amountAtomic, since: now, at: now } };
  if (
    !record ||
    !/^\d+$/.test(record.amount) ||
    // Not seen in the pass before this one.
    now - record.at > AUTO_SWEEP_SEEN_INTERVALS * intervalMs ||
    record.at > now ||
    // It went down: something is using it.
    BigInt(amountAtomic) < BigInt(record.amount)
  )
    return fresh;
  const sat = (since: number) =>
    now - since >= intervalMs - AUTO_SWEEP_SLACK_MS;
  const balance = BigInt(amountAtomic);
  let seen: AutoSweepSeen = {
    amount: record.amount,
    since: record.since,
    at: now,
  };
  if (balance > BigInt(record.amount)) {
    // More than what sat: what arrived waits for its own interval.
    const pending =
      record.pending &&
      /^\d+$/.test(record.pending.amount) &&
      record.pending.since <= now &&
      BigInt(record.pending.amount) > BigInt(record.amount) &&
      // Part of what arrived left again: it starts over.
      BigInt(record.pending.amount) <= balance
        ? record.pending
        : undefined;
    if (pending && sat(pending.since)) {
      // It sat too: the whole of it is what sat now.
      seen = { amount: pending.amount, since: pending.since, at: now };
      if (balance > BigInt(pending.amount))
        seen.pending = { amount: amountAtomic, since: now };
    } else seen.pending = pending ?? { amount: amountAtomic, since: now };
  }
  return sat(seen.since) && BigInt(seen.amount) > 0n
    ? { seen, sellAtomic: seen.amount }
    : { seen };
}

export type AutoSweepLadder = {
  /** Steps the market refused in passes in a row. */
  rung: number;
  /** Refusals in a row that only may be the market, on this step. */
  doubts: number;
  /** The pass of the last refusal. */
  at: number;
};
/** The step of this pass for a token: the bot's slippage, or the step its
 * refusals reached. A refusal older than the pass before is forgotten: the
 * market that refused is gone. */
export function autoSweepStep(
  slippageBps: number,
  entry: AutoSweepLadder | undefined,
  now: number,
  intervalMs: number,
) {
  const ladder = protectiveLadder(slippageBps);
  const kept =
    entry && now - entry.at <= AUTO_SWEEP_SEEN_INTERVALS * intervalMs
      ? entry
      : undefined;
  return {
    ladder,
    entry: kept,
    ...protectiveStep(ladder, kept?.rung ?? 0, AUTO_SWEEP_MAX_IMPACT_BPS),
  };
}
/** The ladder after a sale that did not happen, by the protective sale's
 * own reading of the failure: the market climbs one step; a doubt climbs
 * only after PROTECTIVE_DOUBTFUL_TO_CLIMB passes in a row on the same step,
 * and never past the doubt ceiling; anything else keeps the step. */
export function ladderAfterRefusal(
  message: string,
  ladder: number[],
  entry: AutoSweepLadder | undefined,
  now: number,
): AutoSweepLadder | undefined {
  const kind = classifySaleFailure(message);
  const rung = entry?.rung ?? 0;
  const last = ladder.length - 1;
  if (kind === "market")
    return { rung: Math.min(rung + 1, last), doubts: 0, at: now };
  if (kind === "doubtful") {
    const doubts = (entry?.doubts ?? 0) + 1;
    return doubts >= PROTECTIVE_DOUBTFUL_TO_CLIMB &&
      doubtsMayClimb(ladder, rung)
      ? { rung: rung + 1, doubts: 0, at: now }
      : { rung, doubts, at: now };
  }
  // Nothing was learned about the price: the step it had, if any, stands.
  return entry ? { ...entry, at: now } : undefined;
}
export type AutoSweepNoRoute = { count: number; nextAt: number };
export const noRouteAfter = (
  entry: AutoSweepNoRoute | undefined,
  now: number,
  intervalMs: number,
): AutoSweepNoRoute => {
  const count = Math.min((entry?.count ?? 0) + 1, 20);
  return {
    count,
    nextAt: now + Math.min(AUTO_SWEEP_NO_ROUTE_MAX_MS, intervalMs * 2 ** count),
  };
};

/** A sale that keeps failing for a reason that is not the market. */
export type AutoSweepFailing = {
  count: number;
  nextAt: number;
  reason: string;
};
export const failingAfter = (
  entry: AutoSweepFailing | undefined,
  reason: string,
  now: number,
  intervalMs: number,
): AutoSweepFailing => {
  const count = Math.min((entry?.count ?? 0) + 1, 20);
  return {
    count,
    // The first failure costs nothing: the next pass tries again.
    nextAt:
      now + Math.min(AUTO_SWEEP_FAILURE_MAX_MS, intervalMs * 2 ** (count - 1)),
    reason: reason.slice(0, 160),
  };
};
/** The value lock: whether a route paying `expectedLamports` for a token
 * estimated at `estimateLamports` (the price source) must wait for the
 * owner. An unknown estimate holds nothing: there is nothing to compare. */
export function valueLocked(
  expectedLamports: string | undefined,
  estimateLamports: string | undefined,
) {
  if (!expectedLamports || !estimateLamports) return false;
  if (!/^\d+$/.test(expectedLamports) || !/^\d+$/.test(estimateLamports))
    return false;
  const estimate = BigInt(estimateLamports);
  return (
    estimate >= AUTO_SWEEP_VALUE_LOCK_LAMPORTS &&
    BigInt(expectedLamports) * 100n <
      estimate * BigInt(AUTO_SWEEP_VALUE_FLOOR_PERCENT)
  );
}
/** What the tokens are worth when the price source has no estimate of them
 * (it did not answer, or does not know the token): the quote's own price
 * impact says how far the route pays from the market price, so the value is
 * what it pays over (1 - impact). Without it the lock compared nothing, and
 * a step high on the ladder (no impact limit, a wide slippage) sold at any
 * price, unreviewed. The impact is taken by its size:
 * Jupiter's own figure says a loss as a NEGATIVE number, the measured size
 * impact as a positive one (jupiter.ts effectivePriceImpact), and the
 * limits read both with Math.abs. Undefined when the impact did not come
 * either. */
export function impliedEstimate(
  expectedLamports: string | undefined,
  priceImpactPercent: number | undefined,
) {
  if (!expectedLamports || !/^\d+$/.test(expectedLamports)) return undefined;
  if (priceImpactPercent === undefined || !Number.isFinite(priceImpactPercent))
    return undefined;
  const bps = BigInt(
    Math.min(9_999, Math.round(Math.abs(priceImpactPercent) * 100)),
  );
  return ((BigInt(expectedLamports) * 10_000n) / (10_000n - bps)).toString();
}
/** `why` of a token of unknown value (no estimate, no price impact) that the
 * market already refused at the owner's own limits. */
export const AUTO_SWEEP_UNPRICED_WHY = "sem preço de referência";
/** The value lock on what is signed: a step high on the ladder takes the
 * sale's minimum (sweepFloorSol: the quote less the drift and the step's
 * slippage) far below the quote, and a sandwich can take the sale down to
 * it. That minimum (lamports) when it is under the lock's share of the
 * estimate; undefined when it is not, or there is nothing to compare. */
export function signedFloorLocked(
  expectedLamports: string | undefined,
  estimateLamports: string | undefined,
  slippageBps: number,
) {
  if (!expectedLamports || !estimateLamports) return undefined;
  if (!/^\d+$/.test(expectedLamports) || !/^\d+$/.test(estimateLamports))
    return undefined;
  const estimate = BigInt(estimateLamports);
  if (estimate < AUTO_SWEEP_VALUE_LOCK_LAMPORTS) return undefined;
  const floor = sweepFloorLamports(expectedLamports, slippageBps);
  return floor * 100n < estimate * BigInt(AUTO_SWEEP_VALUE_FLOOR_PERCENT)
    ? floor.toString()
    : undefined;
}

export type AutoSweepRow = {
  mint: string;
  amountAtomic: string;
  decimals: number;
  slippageBps: number;
  /** The step of the slippage ladder it sells on (0: the bot's own). */
  rung?: number;
  /** The token's estimated value by the price source (lamports). */
  estimateLamports?: string;
  /** This pass's quote (lamports): the sale's floor comes from it. */
  expectedOutputAtomic: string;
  state: "waiting" | "running" | "done" | "failed" | "skipped";
  /** The row's swap operation, saved before it is executed. */
  opId?: string;
  receivedSol?: number;
  detail?: string;
};
export type AutoSweepKept = { mint: string; why: string; detail?: string };
/** `why` of a token on the owner's list of tokens not to sell. */
export const AUTO_SWEEP_KEPT_WHY = "marcado para não vender";
export type AutoSweepPass = {
  id: string;
  startedAt: number;
  rows: AutoSweepRow[];
  /** What stayed in the wallet, and why. */
  kept: AutoSweepKept[];
};
/** A token that stays in the wallet pass after pass for one reason. */
export type AutoSweepStuck = {
  why: string;
  passes: number;
  since: number;
  noticeAt?: number;
};
export type AutoSweepState = {
  /** The last pass that listed the wallet. */
  lastPassAt?: number;
  seen: Record<string, AutoSweepSeen>;
  ladder: Record<string, AutoSweepLadder>;
  noRoute: Record<string, AutoSweepNoRoute>;
  failing?: Record<string, AutoSweepFailing>;
  stuck?: Record<string, AutoSweepStuck>;
  /** When the owner was told what the first pass would sell. Absent: no
   * automatic sale yet (cleared while the sweep is off). */
  announcedAt?: number;
  /** Leftovers of stopped operations the owner was told about, by mint. */
  leftoverNotice?: Record<string, number>;
  /** Tokens held by the value lock, and when the owner was last asked. */
  valueHold?: Record<string, number>;
  /** The owner's 🔒 list could not be read with a pass due: since when
   * (absent once it is read again), and when the owner was last told. */
  keepUnreadable?: { since?: number; noticeAt?: number };
  /** Passes in a row that failed as a whole. */
  failedPasses?: {
    count: number;
    reason: string;
    since: number;
    noticeAt?: number;
  };
  /** A pass with a sale that may still be in flight (also after a restart). */
  pass?: AutoSweepPass;
};
export const emptyAutoSweepState = (): AutoSweepState => ({
  seen: {},
  ladder: {},
  noRoute: {},
});

const short = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;
const sol = (value: number) =>
  `${Number(value.toFixed(value >= 1 ? 4 : 6)).toString()} SOL`;
const lamportsSol = (lamports: string | bigint) => sol(Number(lamports) / 1e9);
const percent = (value: number) => `${Number(value.toFixed(1))}%`;
type Symbols = Readonly<Record<string, string | undefined>>;
const labelOf = (symbols: Symbols) => (mint: string) =>
  (symbols[mint] || short(mint)).slice(0, 16);
const amountOf = (amountAtomic: string, decimals: number) => {
  const value = Number(atomicToDecimal(amountAtomic, decimals));
  return Number.isFinite(value) ? String(Number(value.toPrecision(6))) : "—";
};
/** Why a sale deserves a second look, with the numbers: sold above the
 * first slippage step, or AUTO_SWEEP_SHORTFALL_ALERT_BPS or more below its
 * quote or below the token's estimated value. undefined: an ordinary sale. */
export function saleAlert(row: AutoSweepRow): string | undefined {
  const parts: string[] = [];
  if ((row.rung ?? 0) > 0)
    parts.push(
      `vendido no degrau ${(row.rung ?? 0) + 1} de slippage (${row.slippageBps / 100}%)`,
    );
  const below = (reference: string | undefined, name: string) => {
    if (row.receivedSol === undefined || !reference) return;
    const expected = Number(reference) / 1e9;
    if (!(expected > 0)) return;
    const short = (expected - row.receivedSol) / expected;
    if (short * 10_000 >= AUTO_SWEEP_SHORTFALL_ALERT_BPS)
      parts.push(
        `recebeu ${sol(row.receivedSol)}, ${percent(short * 100)} abaixo ${name} (${sol(expected)})`,
      );
  };
  below(row.expectedOutputAtomic, "da cotação");
  below(row.estimateLamports, "do valor estimado");
  return parts.length ? parts.join("; ") : undefined;
}
/** The one notice of a pass that sold something: what it sold and for how
 * much, what it tried and did not sell, what stayed and why. */
export function autoSweepNotice(
  wallet: string,
  pass: AutoSweepPass,
  symbols: Symbols = {},
): NotificationEvent | undefined {
  const sold = pass.rows.filter((row) => row.state === "done");
  if (!sold.length) return undefined;
  const label = labelOf(symbols);
  const received = sold.reduce((sum, row) => sum + (row.receivedSol ?? 0), 0);
  const unread = sold.some((row) => row.receivedSol === undefined);
  const others = pass.rows.filter((row) => row.state !== "done");
  const kept = new Map<string, string[]>();
  for (const item of pass.kept)
    kept.set(item.why, [...(kept.get(item.why) ?? []), label(item.mint)]);
  const alerts = sold.filter((row) => saleAlert(row));
  return {
    type: "wallet-sweep",
    level:
      alerts.length || others.some((row) => row.state === "failed")
        ? "warning"
        : "info",
    wallet,
    title: `Varredura automática: ${sold.length} ${sold.length === 1 ? "token vendido" : "tokens vendidos"} · ${unread ? "≥ " : ""}${sol(received)}${alerts.length ? " · ⚠️ confira" : ""}`,
    details: [
      ...sold.flatMap((row) => {
        const alert = saleAlert(row);
        return [
          `✅ ${label(row.mint)} · ${amountOf(row.amountAtomic, row.decimals)} → ${row.receivedSol !== undefined ? sol(row.receivedSol) : "recibo ainda não lido"} (slippage ${row.slippageBps / 100}%)`,
          ...(alert ? [`⚠️ ${label(row.mint)}: ${alert}`] : []),
        ];
      }),
      ...others.map(
        (row) =>
          `${row.state === "failed" ? "❌" : "⏭"} ${label(row.mint)} · ${row.detail ?? "não vendido"}`,
      ),
      ...[...kept].map(
        ([why, names]) =>
          `${why === AUTO_SWEEP_KEPT_WHY ? `📌 ${SWEEP_KEPT_TEXT.replace(/^m/, "M")}` : `▫️ Ficou (${why})`}: ${names.slice(0, 6).join(", ")}${names.length > 6 ? ` e mais ${names.length - 6}` : ""}`,
      ),
    ].slice(0, 24),
    subject: `wallet-sweep:${pass.id}`,
  };
}
const HOW_TO_STOP =
  "Para não vender: antes da próxima passada, desligue a varredura automática em ⚙️ Ajustes → 🧹 Varredura automática (ou pause as automações em ☰ Mais)";
/** Said one pass before the first automatic sale, and before the leftover
 * of a stopped operation is sold: what the next pass will sell. */
export function autoSweepAnnouncement(
  wallet: string,
  input: {
    rows: Pick<
      AutoSweepRow,
      "mint" | "amountAtomic" | "decimals" | "expectedOutputAtomic"
    >[];
    /** Mint → the stopped operation that left it ("reposição pausada"). */
    leftovers: ReadonlyMap<string, string>;
    /** The very first sale of the automatic sweep. */
    first: boolean;
    /** Tokens of the wallet on the owner's list (mints): seen, not sold. */
    kept?: readonly string[];
    intervalMs: number;
    at: number;
  },
  symbols: Symbols = {},
): NotificationEvent {
  const label = labelOf(symbols);
  const minutes = Math.max(1, Math.round(input.intervalMs / 60_000));
  return {
    type: "wallet-sweep",
    level: "warning",
    wallet,
    title: input.first
      ? `Varredura automática ligada: vou vender ${input.rows.length} ${input.rows.length === 1 ? "token" : "tokens"} na próxima passada`
      : `Varredura automática: sobra de operação parada será vendida na próxima passada`,
    details: [
      ...input.rows.slice(0, 16).map((row) => {
        const leftover = input.leftovers.get(row.mint);
        return `🪙 ${label(row.mint)} · ${amountOf(row.amountAtomic, row.decimals)} · ~${lamportsSol(row.expectedOutputAtomic)}${leftover ? ` · sobra de ${leftover} há mais de ${SWEEP_STOPPED_HOLD_MS / 3_600_000} h` : ""}`;
      }),
      ...(input.rows.length > 16 ? [`… e mais ${input.rows.length - 16}`] : []),
      ...(input.kept?.length
        ? [
            `📌 ${SWEEP_KEPT_TEXT.replace(/^m/, "M")}: ${input.kept.slice(0, 6).map(label).join(", ")}${input.kept.length > 6 ? ` e mais ${input.kept.length - 6}` : ""}`,
          ]
        : []),
      `Nada foi vendido agora. A próxima passada é em ~${minutes} min e vende o que estiver na carteira então${input.first ? ", e daí em diante sem novo aviso: qualquer token, menos USDC, USDT, SOL e os que você marcou para não vender" : ""}.`,
      ...(input.first
        ? []
        : [
            "Para a operação parada usar esse token, retome-a antes disso (Operações).",
          ]),
      HOW_TO_STOP,
    ],
    subject: `wallet-sweep-announce:${input.at}`,
  };
}
/** The value lock held a token: both numbers, and the owner's way to sell
 * it anyway (the Telegram button; reviewed and confirmed like any sale). */
export function valueHoldNotice(
  wallet: string,
  input: {
    mint: string;
    amountAtomic: string;
    decimals: number;
    expectedLamports: string;
    estimateLamports: string;
    slippageBps: number;
    /** Held by the minimum it would sign (signedFloorLocked), lamports. */
    minimumLamports?: string;
    /** The estimate is the quote's own (impliedEstimate): the price source
     * had none. */
    implied?: true;
    at: number;
  },
  symbols: Symbols = {},
): NotificationEvent {
  const name = labelOf(symbols)(input.mint);
  const share = (lamports: string) =>
    percent((Number(lamports) / Number(input.estimateLamports)) * 100);
  const floor = input.minimumLamports;
  return {
    type: "wallet-sweep",
    level: "warning",
    wallet,
    title: floor
      ? `Varredura automática não vendeu ${name}: o mínimo garantido seria ${share(floor)} do valor estimado`
      : `Varredura automática não vendeu ${name}: a rota paga ${share(input.expectedLamports)} do valor estimado`,
    details: [
      `Token: ${name} (${input.mint}) · ${amountOf(input.amountAtomic, input.decimals)}`,
      floor
        ? `Valor estimado: ~${lamportsSol(input.estimateLamports)}. A rota paga ~${lamportsSol(input.expectedLamports)}, mas com a slippage deste degrau (${input.slippageBps / 100}%, depois de recusas do mercado) a venda garantiria só ~${lamportsSol(floor)}.`
        : `Valor estimado: ~${lamportsSol(input.estimateLamports)}. A venda receberia ~${lamportsSol(input.expectedLamports)} (cotação com slippage ${input.slippageBps / 100}%).`,
      floor
        ? `A varredura não assina sozinha uma venda que pode receber menos de ${AUTO_SWEEP_VALUE_FLOOR_PERCENT}% do valor estimado.`
        : `Abaixo de ${AUTO_SWEEP_VALUE_FLOOR_PERCENT}% do valor estimado a varredura não vende sozinha (liquidez rasa ou preço de referência errado).`,
      ...(input.implied
        ? [
            "A fonte de preços não tinha preço deste token: o valor estimado veio do impacto de preço da própria cotação.",
          ]
        : []),
      "O que fazer: vender mesmo assim pelo botão abaixo (com revisão e confirmação), vender aos poucos por fora, ou deixar: pergunto de novo em 24 h se continuar assim.",
    ],
    subject: `wallet-sweep-value:${input.mint}:${Math.floor(input.at / AUTO_SWEEP_STUCK_NOTICE_MS)}`,
    sweepForce: { mint: input.mint },
  };
}
/** Tokens one notice lists (two lines each). */
const STUCK_NOTICE_ITEMS = 10;
const STUCK_ADVICE: [RegExp, string][] = [
  [
    /^conta congelada/,
    "a conta do token está congelada pelo emissor: não dá para vender nem transferir. Nada a fazer por aqui.",
  ],
  [
    /^sem rota/,
    "a Jupiter não tem rota dele para SOL. Continuo perguntando (com intervalos maiores); se quiser se livrar dele, venda ou transfira por fora.",
  ],
  [
    /^cota da Jupiter/,
    "a cota da Jupiter não deixou espaço para as vendas da varredura nessas passadas (o resto da cota fica guardado para as vendas de proteção). Feche o scanner quando não estiver usando, deixe o PnL realizável do TP/SL só nas posições que precisam dele, ou troque de plano.",
  ],
  [
    /^em uso/,
    "uma operação o segura. Abra Operações e conclua, retome ou cancele essa operação: depois disso a varredura vende.",
  ],
  [
    /^sem preço de referência/,
    "o mercado recusou a venda nos seus limites e não há preço dele nem impacto de preço na cotação: sem isso a varredura não aceita sozinha um preço pior. Use 🧹 Vender tudo para SOL no bot para revisar e vender, ou venda por fora.",
  ],
  [
    /^falha/,
    "a venda falha por um motivo que não é o mercado. Continuo tentando com intervalos maiores; tente 🧹 Vender tudo para SOL no bot para ver o erro na hora, ou venda por fora.",
  ],
];
/** Tokens that stayed in the wallet pass after pass: which, how much, why
 * and what to do. */
export function stuckNotice(
  wallet: string,
  items: {
    mint: string;
    amountAtomic: string;
    decimals: number;
    why: string;
    passes: number;
    since: number;
  }[],
  at: number,
  symbols: Symbols = {},
): NotificationEvent {
  const label = labelOf(symbols);
  const hours = (since: number) =>
    Math.max(1, Math.round((at - since) / 3_600_000));
  return {
    type: "wallet-sweep",
    level: "warning",
    wallet,
    title: `Varredura automática: ${items.length} ${items.length === 1 ? "token preso" : "tokens presos"} na carteira`,
    details: items
      .slice(0, STUCK_NOTICE_ITEMS)
      .flatMap((item) => [
        `🚫 ${label(item.mint)} (${item.mint}) · ${amountOf(item.amountAtomic, item.decimals)} · ${item.why} · há ${item.passes} passadas (~${hours(item.since)} h)`,
        `↳ ${STUCK_ADVICE.find(([pattern]) => pattern.test(item.why))?.[1] ?? "confira o token e a operação que o usa."}`,
      ]),
    subject: `wallet-sweep-stuck:${at}`,
  };
}
/** Passes in a row that failed as a whole: nothing is being swept. */
export function failedPassNotice(
  wallet: string,
  failed: { count: number; reason: string; since: number },
  at: number,
): NotificationEvent {
  return {
    type: "wallet-sweep",
    level: "warning",
    wallet,
    title: `Varredura automática parada: ${failed.count} passadas seguidas falharam`,
    details: [
      `Motivo: ${failed.reason}`,
      `Desde ${new Date(failed.since).toISOString().slice(0, 16).replace("T", " ")} UTC nenhum token é vendido pela varredura automática.`,
      /confirmar os tokens de uma operação/.test(failed.reason)
        ? "O que fazer: uma operação em andamento ou pausada usa uma pool que não pôde ser lida, e sem isso nada é dado como livre. Confira o RPC e abra Operações para concluir ou cancelar o que estiver parado."
        : "O que fazer: confira o RPC e a chave da Jupiter em Configurações. Continuo tentando a cada intervalo.",
    ],
    subject: `wallet-sweep-failed:${at}`,
  };
}

/** The owner's 🔒 list cannot be read: the sweep sells nothing, and the way
 * out (the bot's "Refazer a lista"). */
export function keepListUnreadableNotice(
  wallet: string,
  since: number,
  at: number,
): NotificationEvent {
  return {
    type: "wallet-sweep",
    level: "warning",
    wallet,
    title:
      "Varredura automática parada: não consegui ler a lista 🔒 Não vender",
    details: [
      `Há ${Math.max(1, Math.round((at - since) / 60_000))} min não consigo ler a lista de tokens que você marcou para não vender. Sem ela a varredura automática não vende nada.`,
      "Tento de novo sozinho a cada verificação e sigo de onde parei. Se continuar, abra ⚙️ Ajustes → 🧹 Varredura automática no bot e toque em 🗑 Refazer a lista: ela recomeça só com o token de cada Auto Grid em andamento, e você marca de novo os outros que não quer vender.",
    ],
    subject: `wallet-sweep-keep-list:${since}`,
  };
}

export type AutoSweepSettings = {
  /** 0 or less: off. */
  intervalMs: number;
  slippageBps: number;
  priorityFeeLamports: number;
  /** The owner's list of tokens not to sell (mints). */
  keepMints: readonly string[];
};
export type AutoSweepDependencies = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The unlocked vault; null while it is locked. */
  vault: () => { wallet: string; grant: string } | null;
  /** The owner's settings (Ajustes) and this wallet's list of tokens not
   * to sell; null: nobody to answer for it, off. It throws when the list
   * cannot be read: nothing is sold on a list nobody read. */
  settings: (wallet: string) => Promise<AutoSweepSettings | null>;
  /** The owner's interval alone, read without the list (null: nobody to
   * answer for it): whether a pass the unreadable list stops was due.
   * Absent: taken as due. */
  interval?: (wallet: string) => Promise<number | null>;
  /** Global pause of the automations. */
  paused: (wallet: string) => Promise<boolean>;
  /** Mainnet and a Jupiter key. */
  available: () => boolean;
  /** One sweep at a time: undefined while the manual one holds. */
  hold: () => (() => void) | undefined;
  /** A manual sweep is waiting for its turn: the pass stops after the
   * token it is on. Absent: never. */
  yieldTo?: () => boolean;
  tokens: (wallet: string) => Promise<{ holdings: SweepHolding[] }>;
  estimates: (holdings: SweepHolding[]) => Promise<Record<string, string>>;
  quote: (
    mint: string,
    amountAtomic: string,
    slippageBps: number,
    priorityFeeLamports: number,
  ) => Promise<SweepQuoteResult>;
  usage: () => SweepUsage & { protectiveExits: number };
  operations: (wallet: string) => Promise<Operation[]>;
  /** The wallet's operations written since `sinceMs`: with it the whole
   * history is read once per pass, and only what changed after that. */
  operationChanges?: (wallet: string, sinceMs: number) => Promise<Operation[]>;
  exits: (wallet: string) => Promise<PositionExitRule[]>;
  followers: (wallet: string) => Promise<RangeFollowRule[]>;
  /** The rules of "taxas ao sair por cima": a claim one still points at
   * keeps its token for its sale (sweepLocks). Absent: only the claim's
   * own hour (SWEEP_FEES_HOLD_MS). */
  feesAbove?: (wallet: string) => Promise<FeesAboveRule[]>;
  /** A pool's two mints (they never change). */
  poolMints: (pool: string) => Promise<string[]>;
  plan: (
    input: OperationInput,
    wallet: string,
    grant: string,
    requestKey: string,
    options: { jupiterOrigin: JupiterOrigin; sweepId: string; sweepAuto: true },
  ) => Promise<Operation>;
  reviewHash: (op: Operation) => string;
  execute: (
    id: string,
    wallet: string,
    grant: string,
    reviewHash: string,
  ) => Promise<Operation>;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  cancel: (
    id: string,
    wallet: string,
    options: { onlyIf: (op: Operation) => boolean },
  ) => Promise<unknown>;
  /** Why a sale that failed on chain was refused, in the words
   * `classifySaleFailure` reads (the transaction's own logs). */
  chainRefusal?: (
    op: Operation,
    slippageBps: number,
  ) => Promise<string | undefined>;
  /** Net SOL a confirmed swap brought (its verified receipt). */
  received: (op: Operation) => number | undefined;
  symbols?: (mints: string[]) => Promise<Record<string, string>>;
  state: {
    read: (wallet: string) => Promise<AutoSweepState | null>;
    write: (wallet: string, state: AutoSweepState) => Promise<unknown>;
  };
  notify: (event: NotificationEvent) => void;
  audit: (input: AuditInput) => Promise<unknown>;
  log: (message: string) => void;
  active?: (id: string) => boolean;
  /** Engine stopping: nothing new is started. */
  stopping?: () => boolean;
  id?: () => string;
};

const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error ?? "")).split("\n")[0];
/** A planned swap nothing ever signed: safe to cancel unasked. */
const neverSent = (op: Operation) =>
  op.status === "review" && !op.cancelledAt && operationNeverSigned(op);
const settled = (op: Operation) =>
  ["completed", "failed", "cancelled"].includes(op.status) &&
  operationTerminal(op);

/** What a pass knows about the wallet's tokens in use. */
type SweepHeld = {
  /** Mint → why the automatic sweep must not touch it now. */
  locked: Map<string, string>;
  /** Mint → the stopped operation that may have left it. */
  leftovers: Map<string, string>;
};
/** Reasons a token is kept that nothing in the sweep solves: the key the
 * passes are counted under. undefined: it resolves by itself, or is meant. */
function stuckReason(kept: AutoSweepKept): string | undefined {
  // The quota: nothing about the token, but nothing sells it either while
  // it lasts, pass after pass. The gate's own refusal says it in its words.
  if (kept.detail?.startsWith("cota da Jupiter")) return kept.detail;
  if (kept.detail && SWEEP_GATE_HELD.test(kept.detail))
    return "cota da Jupiter perto do limite: a consulta foi retida para as vendas de proteção";
  if (kept.detail && SWEEP_REFUSED_429.test(kept.detail))
    return "cota da Jupiter perto do limite: a Jupiter recusou a consulta (429)";
  if (kept.why === "sem rota")
    return kept.detail === "conta congelada" ? "conta congelada" : "sem rota";
  if (kept.why === AUTO_SWEEP_UNPRICED_WHY) return AUTO_SWEEP_UNPRICED_WHY;
  if (kept.why === "falha repetida")
    return `falha: ${kept.detail ?? "sem detalhe"}`;
  // A paused Zap Out is the automatic resume's to tell (it knows why).
  // So is the token of a fee claim waiting for its own sale (its rule
  // tells, fees-above.ts): it resolves by itself when the rule goes on.
  if (
    kept.why === "em uso" &&
    kept.detail !== SWEEP_PAUSED_ZAP_REASON &&
    kept.detail !== SWEEP_FEES_REASON
  )
    return `em uso: ${kept.detail ?? "operação em andamento"}`;
  return undefined;
}

export function createAutoSweep(d: AutoSweepDependencies) {
  let busy = false;
  /** Pool mints never change: read once per process. */
  const poolMints = new Map<string, string[]>();
  const newId = d.id ?? (() => `auto-${d.now().toString(36)}`);

  /** One pass's reader of what is in use: the first call reads the wallet's
   * whole history, the next ones only what was written since (merged by
   * id). Rules are read every time. `ignore`: the row's own planned swap (a
   * plan under review holds its mint from every OTHER sale). Throws when a
   * held pool cannot be read. */
  function heldReader(wallet: string) {
    const known = new Map<string, Operation>();
    let cursor: number | undefined;
    return async (ignore?: string): Promise<SweepHeld> => {
      const at = d.now();
      if (cursor === undefined || !d.operationChanges) {
        const all = await d.operations(wallet);
        known.clear();
        for (const op of all) known.set(op.id, op);
      } else
        for (const op of await d.operationChanges(wallet, cursor))
          known.set(op.id, op);
      cursor = at;
      const [exits, followers, feesAbove] = await Promise.all([
        d.exits(wallet),
        d.followers(wallet),
        d.feesAbove?.(wallet) ?? [],
      ]);
      const locks = sweepLocks(
        [...known.values()].filter((op) => op.id !== ignore),
        { exits, followers, feesAbove },
        d.active,
        at,
      );
      for (const pool of new Set([
        ...locks.pools.keys(),
        ...locks.autoOnlyPools.keys(),
      ]))
        if (!poolMints.has(pool)) poolMints.set(pool, await d.poolMints(pool));
      // Only what the notice says about a leftover: skipped when unread.
      for (const pool of locks.leftoverPools.keys())
        if (!poolMints.has(pool)) {
          const mints = await d
            .poolMints(pool)
            .catch(
              (error) => (
                logSwallowed("wallet-sweep-auto:heldReader", error),
                undefined
              ),
            );
          if (mints) poolMints.set(pool, mints);
        }
      return {
        // A token of the dollar world is never swept into SOL (its leftovers
        // are sold into USDC by the dollar sweep, dollar-sweep.ts).
        locked: withDollarTokens(
          autoLockedMints(locks, poolMints),
          tokenWorlds([...known.values()], [...exits, ...followers]),
        ),
        leftovers: sweepLeftovers(locks, poolMints).kinds,
      };
    };
  }
  /** A protective exit under way: its sale holding the quota, or a rule
   * that fired on a protective trigger and has not finished. */
  async function protectiveExit(wallet: string) {
    if (d.usage().protectiveExits) return true;
    return (await d.exits(wallet)).some(
      (rule) =>
        rule.state === "exiting" &&
        !rule.endedAt &&
        !!rule.trigger &&
        isProtectiveExit(rule.trigger.kind),
    );
  }
  /** Whether the pass may still act: checked before every quote and sale.
   * `requests`: the Jupiter requests the next step makes (a quote, or the
   * order of a sale); the pass waits for room for them, up to
   * AUTO_SWEEP_ROOM_WAIT_MS, instead of stopping at the first busy instant.
   * 0: the step makes none (the signature: `/swap/v2/execute` has its own
   * bucket), and the requests the sweep itself just made are not held
   * against it. */
  async function stopReason(wallet: string, requests = 0) {
    const others = async () => {
      if (d.stopping?.()) return "o engine está encerrando";
      const vault = d.vault();
      if (!vault || vault.wallet !== wallet) return "cofre travado";
      if (await d.paused(wallet)) return "pausa global das automações";
      if (await protectiveExit(wallet))
        return "há uma saída de proteção em andamento";
      if (d.yieldTo?.()) return AUTO_SWEEP_YIELD_REASON;
      return undefined;
    };
    const first = await others();
    if (first || requests <= 0) return first;
    const room = await waitSweepRoom(
      d.usage,
      d.sleep,
      AUTO_SWEEP_ROOM_WAIT_MS,
      requests,
      () => !!d.stopping?.(),
    );
    // The wait took time: what else may have changed.
    return (
      (await others()) ??
      (room ? undefined : sweepQuotaText(d.usage(), requests))
    );
  }
  async function waitFor(id: string, wallet: string, current: Operation) {
    const started = d.now();
    let op: Operation | null = current;
    while (
      op &&
      !settled(op) &&
      !d.stopping?.() &&
      d.now() - started < AUTO_SWEEP_SALE_WAIT_MS
    ) {
      await d.sleep(POLL_MS);
      op =
        (await d
          .getOperation(id, wallet)
          .catch(
            (error) => (logSwallowed("wallet-sweep-auto:waitFor", error), null),
          )) ?? op;
    }
    return op;
  }
  const symbolsOf = (mints: string[]) =>
    Promise.resolve(d.symbols?.([...new Set(mints)]))
      .catch(
        (error) => (
          logSwallowed("wallet-sweep-auto:symbolsOf", error),
          undefined
        ),
      )
      .then((symbols) => symbols ?? {});
  /** A row's result once its swap settled. False: it may still land. */
  async function outcome(
    state: AutoSweepState,
    row: AutoSweepRow,
    op: Operation | null | undefined,
    settings: AutoSweepSettings | null,
  ) {
    if (!op || !settled(op)) return false;
    if (op.status === "completed") {
      row.state = "done";
      const received = d.received(op);
      if (received !== undefined) row.receivedSol = received;
      delete row.detail;
      delete state.ladder[row.mint];
      delete state.noRoute[row.mint];
      delete state.seen[row.mint];
      delete state.failing?.[row.mint];
      return true;
    }
    row.state = "failed";
    const reason =
      op.steps.find((step) => step.error)?.error ||
      op.recovery?.message ||
      op.status;
    row.detail = `falhou: ${errorText(reason)}`.slice(0, 120);
    // Refused on chain: the transaction's own logs say whether the market
    // did it. Never sent (cancelled, expired unsigned): nothing was learned.
    const message =
      settings &&
      op.status === "failed" &&
      op.steps.some((step) => step.signature && step.status === "failed")
        ? await Promise.resolve(d.chainRefusal?.(op, row.slippageBps)).catch(
            (error) => (
              logSwallowed("wallet-sweep-auto:outcome", error),
              undefined
            ),
          )
        : undefined;
    if (settings)
      refused(state, row, message ?? errorText(reason), settings, undefined, {
        learned: !!message,
      });
    return true;
  }
  /** This token's sale did not happen at this pass. The market (or a doubt)
   * moves its slippage step; anything else is counted, and when it repeats
   * the token waits longer before the next try. `learned: false`: the text
   * is not a refusal to classify (a sale never sent). */
  function refused(
    state: AutoSweepState,
    row: Pick<AutoSweepRow, "mint">,
    message: string,
    settings: AutoSweepSettings,
    at = state.pass?.startedAt ?? d.now(),
    options: { learned?: boolean } = {},
  ) {
    const kind =
      options.learned === false ? "transient" : classifySaleFailure(message);
    if (options.learned !== false) {
      const { ladder, entry } = autoSweepStep(
        settings.slippageBps,
        state.ladder[row.mint],
        at,
        settings.intervalMs,
      );
      const next = ladderAfterRefusal(message, ladder, entry, at);
      if (next) state.ladder[row.mint] = next;
      else delete state.ladder[row.mint];
    }
    if (kind === "market" || kind === "doubtful") {
      delete state.failing?.[row.mint];
      return;
    }
    (state.failing ??= {})[row.mint] = failingAfter(
      state.failing[row.mint],
      message,
      at,
      settings.intervalMs,
    );
  }
  /** Counts, token by token, the passes it stayed in the wallet for a
   * reason nothing here solves, and tells the owner: after
   * AUTO_SWEEP_STUCK_PASSES in a row, each token and reason once a day. */
  async function trackStuck(
    wallet: string,
    state: AutoSweepState,
    now: number,
    kept: AutoSweepKept[],
    rows: AutoSweepRow[],
    balances: ReadonlyMap<string, { amountAtomic: string; decimals: number }>,
  ) {
    const reasons = new Map<string, string>();
    for (const item of kept) {
      const why = stuckReason(item);
      if (why && !reasons.has(item.mint)) reasons.set(item.mint, why);
    }
    // A sale that failed and will wait: the same key as its waiting passes.
    for (const row of rows)
      if (row.state === "failed" && state.failing?.[row.mint])
        reasons.set(row.mint, `falha: ${state.failing[row.mint].reason}`);
      // A sale the quota left unsent, or whose order the gate held.
      else if (
        row.state === "skipped" &&
        row.detail?.startsWith("não executado: cota da Jupiter")
      )
        reasons.set(row.mint, row.detail.slice("não executado: ".length));
      else if (row.detail && SWEEP_GATE_HELD.test(row.detail))
        reasons.set(
          row.mint,
          "cota da Jupiter perto do limite: a ordem foi retida para as vendas de proteção",
        );
      else if (row.detail && SWEEP_REFUSED_429.test(row.detail))
        reasons.set(
          row.mint,
          "cota da Jupiter perto do limite: a Jupiter recusou a ordem (429)",
        );
    const before = state.stuck ?? {};
    const stuck: Record<string, AutoSweepStuck> = {};
    const due: Parameters<typeof stuckNotice>[1] = [];
    for (const [mint, why] of reasons) {
      const balance = balances.get(mint);
      if (!balance) continue;
      const old = before[mint];
      // Amounts and counts in the text change from pass to pass.
      const same =
        old && old.why.replace(/\d+/g, "#") === why.replace(/\d+/g, "#");
      const record: AutoSweepStuck = same
        ? { ...old, why, passes: old.passes + 1 }
        : { why, passes: 1, since: now };
      stuck[mint] = record;
      if (
        record.passes >= AUTO_SWEEP_STUCK_PASSES &&
        now - (record.noticeAt ?? -Infinity) >= AUTO_SWEEP_STUCK_NOTICE_MS &&
        // What does not fit this notice is told by the next pass.
        due.length < STUCK_NOTICE_ITEMS
      ) {
        record.noticeAt = now;
        due.push({ mint, ...balance, ...record });
      }
    }
    state.stuck = stuck;
    if (due.length)
      d.notify(
        stuckNotice(
          wallet,
          due,
          now,
          await symbolsOf(due.map((item) => item.mint)),
        ),
      );
  }
  /** The end of a pass: one notice if it sold something, one audit record
   * if it tried to. */
  async function finish(wallet: string, state: AutoSweepState) {
    const pass = state.pass;
    if (!pass) return;
    delete state.pass;
    await d.state.write(wallet, state);
    const tried = pass.rows.filter((row) => row.opId || row.state === "failed");
    if (!tried.length) return;
    const symbols = await symbolsOf([
      ...pass.rows.map((row) => row.mint),
      ...pass.kept.map((item) => item.mint),
    ]);
    const notice = autoSweepNotice(wallet, pass, symbols);
    if (notice) d.notify(notice);
    const rowsOf = (state: AutoSweepRow["state"]) =>
      pass.rows
        .filter((row) => row.state === state)
        .map((row) => ({
          mint: row.mint,
          operation: row.opId,
          slippageBps: row.slippageBps,
          ...(row.rung ? { rung: row.rung } : {}),
          expectedOutputAtomic: row.expectedOutputAtomic,
          ...(row.estimateLamports
            ? { estimateLamports: row.estimateLamports }
            : {}),
          ...(row.receivedSol !== undefined
            ? { receivedSol: row.receivedSol }
            : {}),
          ...(row.detail ? { reason: row.detail } : {}),
          ...(state === "done" && saleAlert(row)
            ? { alert: saleAlert(row) }
            : {}),
        }));
    await d
      .audit({
        wallet,
        category: "operation",
        level:
          rowsOf("failed").length ||
          pass.rows.some((row) => row.state === "done" && saleAlert(row))
            ? "warning"
            : "info",
        message: "Varredura automática · resultado",
        data: {
          sweepId: pass.id,
          automatic: true,
          sold: rowsOf("done"),
          failed: rowsOf("failed"),
          notRun: rowsOf("skipped"),
          kept: pass.kept,
        },
      })
      .catch(() => undefined);
  }
  /** A pass left open: a sale that was in flight when the pass (or the
   * process) ended. Nothing is sold here. True once the pass is closed. */
  async function settlePass(
    wallet: string,
    state: AutoSweepState,
    settings: AutoSweepSettings | null,
  ) {
    const pass = state.pass!;
    const unsent = (row: AutoSweepRow, detail: string) => {
      row.state = "failed";
      row.detail = detail;
      if (settings)
        refused(state, row, detail, settings, undefined, { learned: false });
    };
    for (const row of pass.rows) {
      if (row.state === "waiting") {
        row.state = "skipped";
        row.detail = "não executado";
        continue;
      }
      if (row.state !== "running") continue;
      if (!row.opId) {
        // Nothing was planned for it yet.
        row.state = "skipped";
        row.detail = "não executado";
        continue;
      }
      // Unreadable is not absent: it may be in flight.
      let op = await d
        .getOperation(row.opId, wallet)
        .catch(
          (error) => (
            logSwallowed("wallet-sweep-auto:settlePass#1", error),
            undefined
          ),
        );
      if (op && neverSent(op)) {
        // Planned and never sent: its plan must not stay executable.
        await d
          .cancel(op.id, wallet, { onlyIf: neverSent })
          .catch(
            (error) => (
              logSwallowed("wallet-sweep-auto:settlePass#2", error),
              undefined
            ),
          );
        op = await d
          .getOperation(row.opId, wallet)
          .catch(
            (error) => (
              logSwallowed("wallet-sweep-auto:settlePass#3", error),
              undefined
            ),
          );
      }
      if (op === null) unsent(row, "interrompido antes do envio");
      else if (!(await outcome(state, row, op, settings))) {
        const live =
          !op ||
          d.active?.(op.id) ||
          [...op.steps, ...(op.previousAttempts ?? [])].some(liveSignature);
        if (live || d.now() - pass.startedAt < AUTO_SWEEP_STUCK_MS) {
          // Still able to land: the pass stays open (and its token in use).
          await d.state.write(wallet, state);
          return false;
        }
        unsent(row, "sem desfecho; confira em Operações");
      }
    }
    await finish(wallet, state);
    return true;
  }

  async function runPass(
    wallet: string,
    state: AutoSweepState,
    settings: AutoSweepSettings,
  ) {
    const now = d.now();
    const { intervalMs } = settings;
    const { holdings } = await d.tokens(wallet);
    const guarded = new Set<string>(SWEEP_PROTECTED_MINTS);
    const keep = new Set<string>(settings.keepMints);
    // The wallet was listed: this is a pass, whatever happens next.
    const kept: AutoSweepKept[] = [];
    const candidates: SweepHolding[] = [];
    const seen: Record<string, AutoSweepSeen> = {};
    const balances = new Map<
      string,
      { amountAtomic: string; decimals: number }
    >();
    for (const holding of holdings) {
      if (holding.mint === SOL || !/^\d+$/.test(holding.amountAtomic)) continue;
      if (BigInt(holding.amountAtomic) <= 0n || seen[holding.mint]) continue;
      balances.set(holding.mint, {
        amountAtomic: holding.amountAtomic,
        decimals: holding.decimals,
      });
      const balance = settledBalance(
        state.seen[holding.mint],
        holding.amountAtomic,
        now,
        intervalMs,
      );
      seen[holding.mint] = balance.seen;
      if (guarded.has(holding.mint))
        kept.push({ mint: holding.mint, why: "protegido" });
      // The owner's list: before anything that would quote or count it.
      else if (keep.has(holding.mint))
        kept.push({ mint: holding.mint, why: AUTO_SWEEP_KEPT_WHY });
      else if (!balance.sellAtomic)
        kept.push({ mint: holding.mint, why: "chegou há pouco" });
      else if ((state.noRoute[holding.mint]?.nextAt ?? 0) > now)
        kept.push({ mint: holding.mint, why: "sem rota" });
      else if ((state.failing?.[holding.mint]?.nextAt ?? 0) > now)
        kept.push({
          mint: holding.mint,
          why: "falha repetida",
          detail: state.failing![holding.mint].reason,
        });
      // Only what sat in the wallet for a whole interval.
      else candidates.push({ ...holding, amountAtomic: balance.sellAtomic });
    }
    const held = (mint: string) => !!seen[mint];
    state.seen = seen;
    for (const map of [
      state.ladder,
      state.noRoute,
      (state.failing ??= {}),
      (state.leftoverNotice ??= {}),
      (state.valueHold ??= {}),
    ])
      for (const mint of Object.keys(map)) if (!held(mint)) delete map[mint];
    state.lastPassAt = now;
    await d.state.write(wallet, state);
    /** The pass is over without a sale: what stayed is counted. */
    const close = async () => {
      await trackStuck(wallet, state, now, kept, [], balances);
      await d.state.write(wallet, state);
    };
    if (!candidates.length) return close();

    const reader = heldReader(wallet);
    const first = await reader();
    const locked = first.locked;
    // Estimates rank the tokens, spare a quote on plain dust (of the part
    // that is sold) and are what the value lock compares a route with.
    const estimates: Record<string, string> = {};
    for (const [mint, lamports] of Object.entries(
      await d
        .estimates(candidates)
        .catch(
          (error) => (
            logSwallowed("wallet-sweep-auto:runPass#1", error),
            {} as Record<string, string>
          ),
        ),
    ))
      if (/^\d+$/.test(lamports)) estimates[mint] = lamports;
    const prepared = prepareSweep({
      holdings: candidates,
      locked,
      estimates,
      keep,
    });
    for (const entry of prepared.settled)
      kept.push({
        mint: entry.mint,
        why:
          entry.status === "in-use"
            ? "em uso"
            : entry.status === "kept"
              ? AUTO_SWEEP_KEPT_WHY
              : entry.status === "dust"
                ? "poeira"
                : entry.status === "no-route"
                  ? "sem rota"
                  : "fora desta passada",
        ...(entry.reason ? { detail: entry.reason } : {}),
      });
    const pass: AutoSweepPass = { id: newId(), startedAt: now, rows: [], kept };
    const valueHeld: Parameters<typeof valueHoldNotice>[1][] = [];
    let stopped: string | undefined;
    for (const [index, holding] of prepared.toQuote.entries()) {
      // The pace first, then the look at the quota: room seen before a
      // pause may be gone after it.
      if (index && !stopped) await d.sleep(QUOTE_PACE_MS);
      stopped ??= await stopReason(wallet, 1);
      if (stopped) {
        kept.push({
          mint: holding.mint,
          why: "fora desta passada",
          detail: stopped,
        });
        continue;
      }
      const step = autoSweepStep(
        settings.slippageBps,
        state.ladder[holding.mint],
        now,
        intervalMs,
      );
      const result = await d.quote(
        holding.mint,
        holding.amountAtomic,
        step.slippageBps,
        settings.priorityFeeLamports,
      );
      // The value lock, before anything else is read from the quote: a
      // route paying a fraction of the token's estimated value is not
      // taken by itself, at any step, and the steps stop climbing for it.
      // The same for the minimum this step would sign: the ladder's
      // slippage never takes it under that share unreviewed.
      // With no estimate from the price source, the quote's own (its
      // price impact) stands in: the lock always has something to compare.
      const implied =
        result.ok && !estimates[holding.mint]
          ? impliedEstimate(
              result.expectedOutputAtomic,
              result.priceImpactPercent,
            )
          : undefined;
      const reference = estimates[holding.mint] ?? implied;
      // Nothing at all to compare (no estimate, no impact), on a step past
      // the owner's own limits: not sold by itself.
      if (result.ok && !reference && step.index > 0) {
        kept.push({
          mint: holding.mint,
          why: AUTO_SWEEP_UNPRICED_WHY,
          detail: `sem preço nem impacto de preço para comparar; a varredura só vende sozinha nos seus limites (slippage ${settings.slippageBps / 100}%)`,
        });
        // The step stands while it is held (it is not forgotten back to the
        // first one): the same reason pass after pass, so the owner is told.
        if (step.entry) state.ladder[holding.mint] = { ...step.entry, at: now };
        continue;
      }
      const routeHeld =
        result.ok && valueLocked(result.expectedOutputAtomic, reference);
      const floorHeld =
        result.ok && !routeHeld
          ? signedFloorLocked(
              result.expectedOutputAtomic,
              reference,
              step.slippageBps,
            )
          : undefined;
      if (result.ok && reference && (routeHeld || floorHeld)) {
        kept.push({
          mint: holding.mint,
          why: "valor baixo",
          detail: floorHeld
            ? `com slippage ${step.slippageBps / 100}% a venda garantiria só ~${lamportsSol(floorHeld)} de ~${lamportsSol(reference)} estimados`
            : `a rota paga ~${lamportsSol(result.expectedOutputAtomic)} de ~${lamportsSol(reference)} estimados`,
        });
        if (
          now - (state.valueHold![holding.mint] ?? -Infinity) >=
          AUTO_SWEEP_STUCK_NOTICE_MS
        ) {
          state.valueHold![holding.mint] = now;
          valueHeld.push({
            mint: holding.mint,
            amountAtomic: holding.amountAtomic,
            decimals: holding.decimals,
            expectedLamports: result.expectedOutputAtomic,
            estimateLamports: reference,
            slippageBps: step.slippageBps,
            ...(floorHeld ? { minimumLamports: floorHeld } : {}),
            ...(implied ? { implied: true as const } : {}),
            at: now,
          });
        }
        continue;
      }
      // A step without an impact limit does not need the impact.
      const judged: SweepQuoteResult =
        result.ok &&
        step.maxPriceImpactBps === undefined &&
        !Number.isFinite(result.priceImpactPercent)
          ? { ...result, priceImpactPercent: 0 }
          : result;
      const entry = quotedEntry(
        holding,
        judged,
        {
          maxPriceImpactBps: step.maxPriceImpactBps ?? Number.MAX_SAFE_INTEGER,
        },
        estimates[holding.mint],
      );
      if (entry.status === "sell") {
        pass.rows.push({
          mint: holding.mint,
          amountAtomic: holding.amountAtomic,
          decimals: holding.decimals,
          slippageBps: step.slippageBps,
          ...(step.index ? { rung: step.index } : {}),
          ...(estimates[holding.mint]
            ? { estimateLamports: estimates[holding.mint] }
            : {}),
          expectedOutputAtomic: entry.valueLamports!,
          state: "waiting",
        });
        continue;
      }
      if (entry.status === "no-route") {
        state.noRoute[holding.mint] = noRouteAfter(
          state.noRoute[holding.mint],
          now,
          intervalMs,
        );
        kept.push({ mint: holding.mint, why: "sem rota" });
      } else if (entry.status === "impact") {
        // Our own limit judging a fresh quote: the market, as in the
        // protective sale. An impact Jupiter did not give is only a doubt.
        refused(
          state,
          holding,
          result.ok && Number.isFinite(result.priceImpactPercent)
            ? "Impacto de preço acima do limite aprovado."
            : "Impacto de preço indisponível; conversão pausada.",
          settings,
          now,
        );
        kept.push({ mint: holding.mint, why: "impacto acima do limite" });
      } else if (entry.status === "dust")
        kept.push({ mint: holding.mint, why: "poeira" });
      else {
        kept.push({
          mint: holding.mint,
          why: "fora desta passada",
          ...(entry.reason ? { detail: entry.reason } : {}),
        });
        // The quote did not arrive (quota, provider): the rest waits. The
        // gate holding it for the protective share is the quota too.
        if (!result.ok && result.kind === "unavailable")
          stopped =
            SWEEP_GATE_HELD.test(result.reason) ||
            SWEEP_REFUSED_429.test(result.reason)
              ? sweepQuotaText(d.usage(), 1)
              : result.reason;
      }
    }
    if (valueHeld.length) {
      const symbols = await symbolsOf(valueHeld.map((item) => item.mint));
      for (const item of valueHeld)
        d.notify(valueHoldNotice(wallet, item, symbols));
    }
    // Said one pass before it is sold: everything, the first time the
    // automatic sweep would sell at all; afterwards, what a stopped
    // operation left. Those rows wait for the next pass.
    const firstSale = state.announcedAt === undefined;
    const announce = pass.rows.filter(
      (row) =>
        firstSale ||
        (first.leftovers.has(row.mint) &&
          state.leftoverNotice![row.mint] === undefined),
    );
    if (announce.length) {
      for (const row of announce) {
        if (first.leftovers.has(row.mint))
          state.leftoverNotice![row.mint] = now;
        kept.push({ mint: row.mint, why: "avisado, vende na próxima passada" });
      }
      state.announcedAt ??= now;
      pass.rows = pass.rows.filter((row) => !announce.includes(row));
      await d.state.write(wallet, state);
      d.notify(
        autoSweepAnnouncement(
          wallet,
          {
            rows: announce,
            leftovers: first.leftovers,
            first: firstSale,
            kept: kept
              .filter((item) => item.why === AUTO_SWEEP_KEPT_WHY)
              .map((item) => item.mint),
            intervalMs,
            at: now,
          },
          await symbolsOf([
            ...announce.map((row) => row.mint),
            ...kept
              .filter((item) => item.why === AUTO_SWEEP_KEPT_WHY)
              .map((item) => item.mint),
          ]),
        ),
      );
      await d
        .audit({
          wallet,
          category: "operation",
          level: "info",
          message: "Varredura automática · aviso prévio",
          data: {
            automatic: true,
            first: firstSale,
            tokens: announce.map((row) => ({
              mint: row.mint,
              amountAtomic: row.amountAtomic,
              expectedOutputAtomic: row.expectedOutputAtomic,
              ...(first.leftovers.has(row.mint)
                ? { leftover: first.leftovers.get(row.mint) }
                : {}),
            })),
          },
        })
        .catch(() => undefined);
    }
    if (!pass.rows.length) return close();
    // Durable before anything is planned: a restart finds the pass.
    state.pass = pass;
    await d.state.write(wallet, state);
    let halted: string | undefined;
    /** Why this token is not sold now, in the row's words: an operation
     * started since the pass listed the wallet holds it, or the owner
     * marked it since (his list is read again; unreadable: not sold). */
    const heldNow = async (mint: string, ignore?: string) => {
      const reason = (await reader(ignore)).locked.get(mint);
      if (reason) return `em uso (${reason}), não vendido`;
      const current = await d.settings(wallet);
      return !current || current.keepMints.includes(mint)
        ? SWEEP_KEPT_TEXT
        : undefined;
    };
    for (const [index, row] of pass.rows.entries()) {
      // Room for the order of the sale, waited for before it is planned.
      halted ??= await stopReason(wallet, 1);
      if (halted) {
        row.state = "skipped";
        row.detail = `não executado: ${halted}`;
        continue;
      }
      row.state = "running";
      await d.state.write(wallet, state);
      let planned: Operation | undefined;
      try {
        const vault = d.vault();
        if (!vault || vault.wallet !== wallet) throw new Error("cofre travado");
        let reason = await heldNow(row.mint);
        if (!reason) {
          const step = autoSweepStep(
            settings.slippageBps,
            state.ladder[row.mint],
            now,
            intervalMs,
          );
          const op = await d.plan(
            {
              action: "swap",
              inputMint: row.mint,
              outputMint: SOL,
              // Exactly what sat in the wallet, never what arrived since.
              swapAmount: atomicToDecimal(row.amountAtomic, row.decimals),
              slippageBps: row.slippageBps,
              priorityFeeLamports: settings.priorityFeeLamports,
              ...(step.maxPriceImpactBps !== undefined
                ? { zapMaxPriceImpactBps: step.maxPriceImpactBps }
                : {}),
              zapMinOutputSol: sweepFloorSol(
                row.expectedOutputAtomic,
                row.slippageBps,
              ),
            },
            wallet,
            vault.grant,
            `${pass.id}-${index}`,
            { jupiterOrigin: "sweep", sweepId: pass.id, sweepAuto: true },
          );
          planned = op;
          // Saved before it is sent: a restart follows this operation.
          row.opId = op.id;
          await d.state.write(wallet, state);
          // And again right before the signature: the quote and the
          // simulation took their time too. Not the quota: the signature
          // asks Jupiter's other bucket, and the order this sale just made
          // was budgeted before it.
          reason = await heldNow(row.mint, op.id);
          const stop = reason ? undefined : await stopReason(wallet);
          if (stop) {
            await d.cancel(op.id, wallet, { onlyIf: neverSent });
            halted = stop;
            row.state = "skipped";
            row.detail = `não executado: ${stop}`;
          } else if (!reason) {
            const current = await waitFor(
              op.id,
              wallet,
              await d.execute(op.id, wallet, vault.grant, d.reviewHash(op)),
            );
            if (!(await outcome(state, row, current, settings))) {
              // Still able to land: the pass stays open; the rest waits for
              // another pass (this token is in use until it settles).
              for (const rest of pass.rows.slice(index + 1)) {
                rest.state = "skipped";
                rest.detail = "não executado";
              }
              await d.state.write(wallet, state);
              return;
            }
          } else await d.cancel(op.id, wallet, { onlyIf: neverSent });
        }
        if (reason) {
          row.state = "skipped";
          row.detail = reason;
        }
      } catch (error) {
        const message = errorText(error);
        halted = sweepInterrupted(error);
        row.state = "failed";
        row.detail = `não vendido: ${message}`.slice(0, 160);
        let landed = false;
        if (planned) {
          // A swap planned but not sent must not stay executable; one whose
          // signature may have left is followed, never cancelled.
          await d
            .cancel(planned.id, wallet, { onlyIf: neverSent })
            .catch(
              (error) => (
                logSwallowed("wallet-sweep-auto:runPass#2", error),
                undefined
              ),
            );
          const after = await d
            .getOperation(planned.id, wallet)
            .catch(
              (error) => (
                logSwallowed("wallet-sweep-auto:runPass#3", error),
                undefined
              ),
            );
          if (after === undefined || (after && !settled(after))) {
            row.state = "running";
            for (const rest of pass.rows.slice(index + 1)) {
              rest.state = "skipped";
              rest.detail = "não executado";
            }
            await d.state.write(wallet, state);
            return;
          }
          // It was sent and confirmed although the execution threw.
          if (after?.status === "completed") {
            await outcome(state, row, after, settings);
            landed = true;
          }
        }
        // Refused before any signature: read as the protective sale reads it.
        if (!landed && !halted) refused(state, row, message, settings, now);
      }
      await d.state.write(wallet, state);
      if (index < pass.rows.length - 1 && row.opId && !halted)
        await d.sleep(SALE_PACE_MS);
    }
    await trackStuck(wallet, state, now, kept, pass.rows, balances);
    await finish(wallet, state);
  }

  /** The owner's 🔒 list cannot be read: nothing is sold (nobody sells on a
   * list nobody read). A pass that was due is the start of an episode, told
   * once it lasts (AUTO_SWEEP_LIST_TELL_MS) with the way out; switched off,
   * under the global pause or with no pass due, nothing is lost. */
  async function listUnreadable(wallet: string, reason: string) {
    const interval = d.interval ? await d.interval(wallet) : undefined;
    if (interval === null || (interval !== undefined && !(interval > 0)))
      return "off";
    if (await d.paused(wallet)) return "paused";
    if (!d.available()) return "unavailable";
    const state = (await d.state.read(wallet)) ?? emptyAutoSweepState();
    const now = d.now();
    if (interval !== undefined && now - (state.lastPassAt ?? 0) < interval)
      return "waiting";
    const episode = { ...state.keepUnreadable };
    let changed = false;
    if (episode.since === undefined) {
      episode.since = now;
      changed = true;
      d.log(`[varredura] Lista 🔒 Não vender ilegível: ${reason}`);
    }
    if (
      now - episode.since >= AUTO_SWEEP_LIST_TELL_MS &&
      !(episode.noticeAt !== undefined && episode.noticeAt >= episode.since) &&
      now - (episode.noticeAt ?? -Infinity) >= AUTO_SWEEP_LIST_NOTICE_MS
    ) {
      episode.noticeAt = now;
      changed = true;
      d.notify(keepListUnreadableNotice(wallet, episode.since, now));
      await d
        .audit({
          wallet,
          category: "operation",
          level: "warning",
          message: "Varredura automática · lista 🔒 Não vender ilegível",
          data: { automatic: true, since: episode.since, reason },
        })
        .catch(() => undefined);
    }
    if (changed) {
      state.keepUnreadable = episode;
      await d.state.write(wallet, state);
    }
    return "keep-list-unreadable";
  }

  /** One look at the clock; a pass when its time has come. Returns what it
   * did, for the tests and the log. */
  async function tick(): Promise<string> {
    if (busy) return "busy";
    busy = true;
    try {
      const vault = d.vault();
      if (!vault) return "locked";
      const { wallet } = vault;
      let settings: AutoSweepSettings | null;
      try {
        settings = await d.settings(wallet);
      } catch (error) {
        // By name: this module stays free of the store (keep-list.ts).
        if (
          !(error instanceof Error && error.name === "KeepListUnreadableError")
        )
          throw error;
        return await listUnreadable(wallet, errorText(error));
      }
      const state = (await d.state.read(wallet)) ?? emptyAutoSweepState();
      // The list is read again: its episode is over (when the owner was
      // last told stays, for the spacing of the next one).
      if (state.keepUnreadable?.since !== undefined) {
        const { noticeAt } = state.keepUnreadable;
        if (noticeAt === undefined) delete state.keepUnreadable;
        else state.keepUnreadable = { noticeAt };
        await d.state.write(wallet, state);
      }
      // A pass with a sale still in flight (also from before a restart) is
      // closed first: that sale is recognized, never repeated.
      if (state.pass && !(await settlePass(wallet, state, settings)))
        return "in-flight";
      if (!settings || !(settings.intervalMs > 0)) {
        // Switched off: the next time it is on, it says first what it sells.
        if (state.announcedAt !== undefined) {
          delete state.announcedAt;
          await d.state.write(wallet, state);
        }
        return "off";
      }
      if (await d.paused(wallet)) return "paused";
      if (!d.available()) return "unavailable";
      if (d.now() - (state.lastPassAt ?? 0) < settings.intervalMs)
        return "waiting";
      // Never while a protective exit is under way.
      if (await protectiveExit(wallet)) return "protective-exit";
      if (d.stopping?.()) return "stopping";
      const release = d.hold();
      // The manual sweep is reviewing or selling: this pass waits for it.
      if (!release) return "manual";
      try {
        await runPass(wallet, state, settings);
        if (state.failedPasses) {
          delete state.failedPasses;
          await d.state.write(wallet, state);
        }
        return "pass";
      } catch (error) {
        // The pass failed as a whole (the wallet or a held pool could not
        // be read): recorded, tried again at the next interval, and told
        // once it repeats.
        const now = d.now();
        const reason = errorText(error).slice(0, 200);
        const before = state.failedPasses;
        const failed = {
          count: (before?.count ?? 0) + 1,
          reason,
          since: before?.since ?? now,
          ...(before?.noticeAt !== undefined
            ? { noticeAt: before.noticeAt }
            : {}),
        };
        state.failedPasses = failed;
        state.lastPassAt = now;
        d.log(`[varredura] Passada ${failed.count} falhou: ${reason}`);
        if (
          failed.count >= AUTO_SWEEP_FAILED_PASSES &&
          now - (failed.noticeAt ?? -Infinity) >= AUTO_SWEEP_STUCK_NOTICE_MS
        ) {
          failed.noticeAt = now;
          d.notify(failedPassNotice(wallet, failed, now));
        }
        await d.state
          .write(wallet, state)
          .catch(
            (error) => (
              logSwallowed("wallet-sweep-auto:tick", error),
              undefined
            ),
          );
        await d
          .audit({
            wallet,
            category: "operation",
            level: "warning",
            message: "Varredura automática · passada falhou",
            data: { automatic: true, count: failed.count, reason },
          })
          .catch(() => undefined);
        return "failed";
      } finally {
        release();
      }
    } finally {
      busy = false;
    }
  }
  return { tick };
}
