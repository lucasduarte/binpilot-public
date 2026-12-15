import Decimal from "decimal.js";
import { isolatedOpen } from "./sale-isolated-state";
import {
  exitHeldByOwner,
  exitSaleStanding,
  exitPausedByOwner,
} from "./exit-hold";
import { liveSignature, recoveryJobActive } from "./operation-state";
import { exitOnlySells, exitRuleGone } from "./position-exit-access";
import { classifySaleFailure, isProtectiveSale } from "./protective-sale";
import { keptMints } from "./kept-tokens";
import { SOL } from "./tokens";
import { saleOutputOf } from "./sale-output";
import type { NotificationEvent } from "./notify";
import type { Operation, PositionExitRule } from "./types";
import { logSwallowed } from "./diagnostic-log";

/** A paused Zap Out resumes by itself.
 *
 * The wallet sweep never sells the token of a Zap Out that has not ended, so
 * the Zap Out must sell it: every few minutes the engine resumes the paused
 * ones of the vault's wallet through the very path of the "▶️ Retomar"
 * button (`executeVaultOperation`: for an exit a TP/SL rule owns, the rule's
 * own resume; once that rule is archived or removed, the operation's own
 * execution). Nothing here signs, quotes or changes a limit: it only
 * decides WHEN that button is pressed, and when it must not be. One
 * operation per look, and none while a protective exit is selling.
 *
 * Never against the owner: what he paused, switched off, removed or took
 * to review stays his, and that is read from the operation itself
 * (`exitHold`, exit-hold.ts), which outlives the TP/SL rule. The rest of an
 * exit whose rule is gone is resumed only with a proof that the SYSTEM
 * paused it; with none, it waits for the owner.
 *
 * What it will never sell is said, not left in silence: a Zap Out that waits
 * for the owner is told once a day, and one whose tokens are no longer in
 * the wallet is given up (cancelled, so the sweep is free of it), whether
 * it was being resumed or waited for the owner: there is nothing left for
 * him to confirm.
 *
 * Decisions (pure) first, the service after them. */

/** Minutes between two looks at the paused Zap Outs. */
export const ZAP_RESUME_INTERVAL_MS = 3 * 60_000;
/** The wait doubles each time a resume pauses again for the same reason
 * (3, 6, 12, 24, 48 min) up to this. */
export const ZAP_RESUME_BACKOFF_MAX_MS = 60 * 60_000;
/** At most one "still trying" notice per operation in this window. */
export const ZAP_RESUME_NOTICE_MS = 60 * 60_000;
export const ZAP_RESUME_STATE_KIND = "zap-auto-resume";
/** A Zap Out the automatic resume will not touch is told to the owner once
 * it has waited this long, then once in each ZAP_OWNER_NOTICE_MS. */
export const ZAP_OWNER_NOTICE_AFTER_MS = 30 * 60_000;
export const ZAP_OWNER_NOTICE_MS = 24 * 60 * 60_000;
/** After this many resumes in a row that paused again for the same reason,
 * the wallet is read: with none of its tokens there in the amount it must
 * sell, at two looks in a row that read it, the Zap Out is given up. */
export const ZAP_ZOMBIE_FAILURES = 4;
/** Operations listed in each part of the first look's notice. */
export const ZAP_FIRST_NOTICE_LINES = 8;

/** The wait after `failures` resumes in a row that paused again for the same
 * reason. */
export const zapResumeBackoffMs = (failures: number) =>
  Math.min(
    ZAP_RESUME_BACKOFF_MAX_MS,
    ZAP_RESUME_INTERVAL_MS * 2 ** Math.max(0, Math.min(failures, 20) - 1),
  );

/** Pauses another try does not solve without the owner. Each one is a
 * permanent fact of the record or of the configuration:
 * - the sale failures `classifySaleFailure` calls fatal: the Jupiter key
 *   refused or missing, not on mainnet, parameters Jupiter refuses, a
 *   priority fee above the configured limit, an order that is not this
 *   wallet's, and a transaction the swap guard refused (an instruction it
 *   does not authorize, or bytes outside the approved quote);
 * - a swap that diverges from what the Zap Out authorized;
 * - a conversion that was cancelled (a new swap must be prepared);
 * - an old Zap Out with a signed conversion of ambiguous size;
 * - withdrawal receipts that are final and unusable (rent not proved, an
 *   invalid SOL receipt): the SOL minimum cannot be distributed. Not the
 *   rent of a protective exit: see RENT_UNPROVEN_PAUSE;
 * - a token that was not in the approved preview, or a minimum that cannot
 *   be distributed among the tokens: selling would go beyond the approval;
 * - a Zap Out without approved limits (impact, SOL minimum): the resume
 *   path itself refuses it until the owner reviews it. */
const NEEDS_OWNER = [
  /^O swap diverge do Zap Out autorizado/,
  /^Conversão cancelada/,
  /^Zap Out antigo com conversão assinada/,
  /^Recibo da retirada sem aluguel comprovado/,
  /^Recibo de SOL (encapsulado )?inválido/,
  /^Recibo de USDC inválido/,
  /^Token não incluído na prévia aprovada/,
  /^Não foi possível distribuir o mínimo líquido/,
  /^Revise o Zap Out para aprovar/,
  // A sale sized at `confirmed` whose withdrawal the chain did not keep as
  // its receipts say (sale-at-confirmed.ts): trying again changes nothing.
  /^Retirada não finalizada como no recibo/,
];
/** The pause for a withdrawal receipt without its rent proof (zap-out.ts).
 * A take profit and a manual Zap Out still pause there, for the owner. A
 * protective exit no longer does: it sells on the ladder, which distributes
 * no minimum. One that an older version paused for it (before anything was
 * sized: the record has no `zapOut` at all) is therefore resumed like any
 * other pause, and the resume sells. */
const RENT_UNPROVEN_PAUSE = /^Recibo da retirada sem aluguel comprovado/;
/** The owner paused this token on purpose (zap-out.ts, pauseZapToken). */
const PAUSED_BY_OWNER = /^Conversão pausada por você/;
export const zapPauseNeedsOwner = (
  reason: string,
  /** The operation paused for it: what one kind of exit needs the owner
   * for, another may not. */
  op?: Pick<Operation, "input" | "details">,
) =>
  !(op && isProtectiveSale(op) && RENT_UNPROVEN_PAUSE.test(reason)) &&
  (classifySaleFailure(reason) === "fatal" ||
    NEEDS_OWNER.some((pattern) => pattern.test(reason)));

type ZapToken = NonNullable<Operation["zapOut"]>["tokens"][number];
/** What a Zap Out paused before its sale was sized would sell: the tokens
 * (never SOL, never the ones the operation says to keep) its confirmed
 * steps brought, by their receipts. Empty when a receipt is missing or
 * unreadable: nothing is then said to be gone from the wallet. */
function unsizedTokens(op: Operation): ZapToken[] {
  try {
    const steps = op.steps.filter((step) => step.status === "confirmed");
    if (!steps.length || steps.length !== op.steps.length) return [];
    const keep = keptMints(op);
    // (The dollar world's USDC is what the tokens are sold into, not a token
    // to sell.)
    const output = saleOutputOf(op.quote ?? op.input.quote).mint;
    const totals = new Map<string, { raw: Decimal; decimals: number }>();
    for (const step of steps) {
      const found = (op.events ?? []).filter(
        (event) => event.signature === step.signature,
      );
      if (found.length !== 1 || !found[0].receiptVerified) return [];
      for (const token of found[0].tokens) {
        if (token.mint === SOL || token.mint === output || keep.has(token.mint))
          continue;
        const raw = new Decimal(token.delta);
        const before = totals.get(token.mint);
        if (
          !raw.isFinite() ||
          !raw.isInteger() ||
          !Number.isInteger(token.decimals) ||
          (before && before.decimals !== token.decimals)
        )
          return [];
        totals.set(token.mint, {
          raw: (before?.raw ?? new Decimal(0)).plus(raw),
          decimals: token.decimals,
        });
      }
    }
    return [...totals]
      .filter(([, total]) => total.raw.gt(0))
      .map(([mint, total]) => ({
        mint,
        amount: total.raw.div(new Decimal(10).pow(total.decimals)).toFixed(),
        decimals: total.decimals,
        attempts: 0,
      }));
  } catch {
    return [];
  }
}
const openTokens = (op: Operation) =>
  op.zapOut
    ? op.zapOut.tokens.filter((token) => !token.completed)
    : op.input.zapOut && op.status === "completed"
      ? unsizedTokens(op)
      : [];
/** Why it is paused, in its own words: the reasons of the tokens still to
 * sell, else the operation's message, else the rule's. */
export function zapPauseReasons(
  op: Operation,
  rule?: Pick<
    PositionExitRule,
    "message" | "endedAt" | "messageBeforeEnd"
  > | null,
) {
  const tokens = openTokens(op)
    .filter((token) => token.paused && token.pauseReason)
    .map((token) => token.pauseReason!);
  if (tokens.length) return [...new Set(tokens)];
  const message =
    (op.input.exitRuleId
      ? // An archived rule's message is the archive's: what it said before.
        rule?.endedAt
        ? rule.messageBeforeEnd
        : rule?.message
      : undefined) ||
    op.recovery?.message ||
    op.zapOut?.message ||
    "";
  return message ? [message] : [];
}
/** "The same reason" across attempts: amounts, percentages and counts in
 * the text change from one attempt to the next. */
export const zapPauseKey = (reasons: string[]) =>
  reasons
    .map((reason) => reason.replace(/\d+([.,]\d+)?/g, "#").slice(0, 160))
    .sort()
    .join(" | ");

/** Paused in its conversion, or before anything of it was sized: a pause
 * born there (the rent proof, a receipt that is not of the final slot, an
 * invalid SOL receipt, a recovery that gave up) leaves the record with no
 * `zapOut` at all, and the tokens of the withdrawal in the wallet all the
 * same. Whatever its reason, it is judged like any other pause: resumed, or
 * told to the owner as waiting for him. */
const zapPaused = (op: Operation) =>
  op.zapOut?.state === "paused" ||
  (!op.zapOut && op.recovery?.state === "paused");
export const ZAP_ORPHAN_REASON =
  "A conversão ficou sem execução ativa depois de um reinício do engine.";
/** A Zap Out left "running" by a process that is gone: a manual one, or a
 * TP/SL exit whose rule is gone too (`ruleGone`: nothing restores it). */
export const zapOutOrphaned = (
  op: Operation,
  active: (id: string) => boolean = recoveryJobActive,
  ruleGone = false,
) =>
  !!op.input.zapOut &&
  (!op.input.exitRuleId || ruleGone) &&
  !op.cancelledAt &&
  op.status === "completed" &&
  op.zapOut?.state !== "completed" &&
  op.recovery?.state === "running" &&
  !active(op.id);

export type ZapResumeVerdict =
  | { resume: true; reasons: string[] }
  | {
      resume: false;
      /** `not-paused`: nothing to resume. `owner`: paused on purpose.
       * `needs-owner`: another try does not solve it. `in-flight`: an
       * earlier sale may still confirm. `rule`: the TP/SL that owns it is
       * not waiting for a resume. `unproven`: its TP/SL is gone and
       * nothing proves the system paused it. */
      why:
        | "not-paused"
        | "owner"
        | "needs-owner"
        | "in-flight"
        | "rule"
        | "unproven";
      detail?: string;
    };
/** The verdicts that wait for the owner (he is told: `waitsForOwner`). */
export const zapWaitsForOwner = (verdict: ZapResumeVerdict) =>
  !verdict.resume &&
  (verdict.why === "owner" ||
    verdict.why === "needs-owner" ||
    verdict.why === "rule" ||
    verdict.why === "unproven");
/** The ones among them that are given up once the wallet no longer holds
 * their tokens. Not `rule`: a TP/SL rule that is still there answers for
 * its exit. */
export const zapWaitGivenUpWhenGone = (verdict: ZapResumeVerdict) =>
  zapWaitsForOwner(verdict) && !verdict.resume && verdict.why !== "rule";
export const ZAP_UNPROVEN_PAUSE =
  "o TP/SL desta saída não existe mais e nada registra quem a pausou: confirme a venda com ▶️ Retomar";
/** The TP/SL rule of this exit is gone (archived with its closed position,
 * or removed) and only the sale is left: no rule will resume it, so it is
 * resumed as the operation it is. */
export const zapRuleGone = (
  op: Operation,
  rule: Pick<PositionExitRule, "id" | "endedAt"> | null | undefined,
) =>
  !!op.input.exitRuleId &&
  exitOnlySells(op) &&
  exitRuleGone(rule) &&
  (!rule || rule.id === op.input.exitRuleId);
/** Whether the automatic resume may press "Retomar" on this operation now.
 * `children`: its conversion swaps; `rule`: the TP/SL rule that owns the
 * exit, when one does (null or absent: it was removed). */
export function zapResumeVerdict(
  op: Operation,
  context: {
    children?: Operation[];
    rule?: PositionExitRule | null;
    active?: (id: string) => boolean;
  } = {},
): ZapResumeVerdict {
  const active = context.active ?? recoveryJobActive;
  // The conversion of a withdrawal that is complete, not ended and not
  // cancelled. A withdrawal still incomplete is not resumed here: its
  // remaining steps touch the position again.
  if (
    !op.input.zapOut ||
    op.cancelledAt ||
    op.status !== "completed" ||
    op.zapOut?.state === "completed"
  )
    return { resume: false, why: "not-paused" };
  // Recorded as running with no job of this process working on it (the
  // engine restarted in the middle of a conversion nobody else restores: a
  // TP/SL exit is restored by its rule). Nothing would ever sell its tokens.
  const gone = zapRuleGone(op, context.rule);
  const orphan = zapOutOrphaned(op, active, gone);
  if (!orphan && (op.recovery?.state === "running" || !zapPaused(op)))
    return { resume: false, why: "not-paused" };
  const steps = (o: Operation) => [...o.steps, ...(o.previousAttempts ?? [])];
  // Never while a sale already sent may still confirm (the resume itself
  // also keeps every signature that is not finalized as failed).
  const busy = [op, ...(context.children ?? [])].find(
    (o) =>
      active(o.id) || steps(o).some(liveSignature) || o.status === "executing",
  );
  if (busy)
    return {
      resume: false,
      why: "in-flight",
      detail: "uma venda anterior ainda pode confirmar",
    };
  // Tokens still in the temporary account of an isolated sale
  // (sale-isolated.ts) are on their way back to the wallet's own account:
  // nothing is resumed, and nothing is given up as "no longer in the
  // wallet", before that account is proven gone.
  if (openTokens(op).some(isolatedOpen))
    return {
      resume: false,
      why: "in-flight",
      detail:
        "os tokens ainda estão voltando da conta temporária da venda de proteção",
    };
  if (openTokens(op).some((t) => PAUSED_BY_OWNER.test(t.pauseReason ?? "")))
    return { resume: false, why: "owner", detail: "token pausado por você" };
  // The owner's word on this sale, on the operation itself: it holds with
  // or without the rule (exit-hold.ts).
  if (exitHeldByOwner(op))
    return { resume: false, why: "owner", detail: op.exitHold!.reason };
  if (gone) {
    // Every pause of a rule stops its operation ("stopped"), the owner's or
    // not, and the rule is no longer there to tell them apart. Resumed only
    // with a proof that the pause is the system's: the mark, or what the
    // rule said when it was archived. No proof is not a proof.
    const standing = exitSaleStanding(op, context.rule);
    if (standing === "owner")
      return {
        resume: false,
        why: "owner",
        detail: context.rule?.messageBeforeEnd,
      };
    if (standing !== "system")
      return { resume: false, why: "unproven", detail: ZAP_UNPROVEN_PAUSE };
  } else if (op.input.exitRuleId) {
    const rule = context.rule;
    // The rule gets the execution back: it must be the one waiting for it.
    if (
      !rule ||
      rule.id !== op.input.exitRuleId ||
      rule.pendingOperation !== op.id ||
      rule.endedAt ||
      rule.state !== "paused"
    )
      return {
        resume: false,
        why: "rule",
        detail: "o TP/SL desta posição não está esperando uma retomada",
      };
    if (exitPausedByOwner(rule))
      return { resume: false, why: "owner", detail: rule.message };
  } else if (!orphan && op.recovery?.state !== "paused")
    // "stopped": the owner interrupted it, or a review of what is left
    // ("assumir conversão manual") is open on it.
    return { resume: false, why: "owner", detail: op.recovery?.message };
  const reasons = orphan
    ? [ZAP_ORPHAN_REASON]
    : zapPauseReasons(op, context.rule);
  // What the operation itself says counts too: the message of a rule that
  // owns the exit only says that it was interrupted.
  const blocking = [
    ...reasons,
    ...(orphan ? [] : [op.recovery?.message ?? ""]),
  ].find((reason) => zapPauseNeedsOwner(reason, op));
  if (blocking) return { resume: false, why: "needs-owner", detail: blocking };
  return { resume: true, reasons };
}

/** What the service remembers of one operation between passes. */
export type ZapResumeRecord = {
  /** `zapPauseKey` of the pause the last attempt tried to get past. */
  key: string;
  /** Tokens it had sold by then: one more is progress. */
  completed: number;
  /** Attempts in a row that paused again for that reason. */
  failures: number;
  lastAttemptAt: number;
  lastNoticeAt?: number;
  /** Why the resume path itself refused the last attempt, when it did. */
  refusal?: string;
};
/** A Zap Out the automatic resume does not touch: since when, why, and
 * when the owner was last told. */
export type ZapWaitingRecord = {
  key: string;
  since: number;
  noticeAt?: number;
};
export type ZapResumeState = {
  operations: Record<string, ZapResumeRecord>;
  waiting?: Record<string, ZapWaitingRecord>;
  /** When the owner was told what the automatic resume would do with the
   * Zap Outs it found the first time it looked at this wallet. Absent: it
   * has not looked yet, and resumes nothing before telling. */
  announcedAt?: number;
};
const completedCount = (op: Operation) =>
  (op.zapOut?.tokens ?? []).filter((token) => token.completed).length;
/** When this operation may be tried again, given what the last attempt met;
 * `failures`: how many attempts in a row the same pause has survived. */
export function zapResumeSchedule(
  op: Operation,
  reasons: string[],
  record: ZapResumeRecord | undefined,
) {
  const key = zapPauseKey(reasons);
  const same =
    !!record && record.key === key && completedCount(op) <= record.completed;
  const failures = same ? record.failures : 0;
  return {
    key,
    failures,
    nextAt: same ? record.lastAttemptAt + zapResumeBackoffMs(failures) : 0,
  };
}
/** Whether the wallet no longer holds what this Zap Out still has to sell:
 * every token left, in less than the amount it sells (sold some other way,
 * moved out). `balances`: mint → atomic balance, absent = none. False when
 * it has no token list, or an amount that cannot be read. */
export function zapOutTokensGone(
  op: Operation,
  balances: Readonly<Record<string, string | undefined>>,
) {
  const tokens = openTokens(op);
  if (!tokens.length) return false;
  return tokens.every((token) => {
    const held = balances[token.mint] ?? "0";
    if (!/^\d+$/.test(held)) return false;
    let needed: Decimal;
    try {
      needed = new Decimal(token.amount).mul(
        new Decimal(10).pow(token.decimals),
      );
    } catch {
      return false;
    }
    return needed.isFinite() && needed.gt(0) && new Decimal(held).lt(needed);
  });
}

export const ZAP_GONE_DUST_DIVISOR = 1000;
/** Whether every token this Zap Out still has to sell left the wallet:
 * balance zero or dust (ZAP_GONE_DUST_DIVISOR). False when it has no token
 * list, or an amount or a balance that cannot be read. */
export function zapOutTokensLeftWallet(
  op: Operation,
  balances: Readonly<Record<string, string | undefined>>,
) {
  const tokens = openTokens(op);
  if (!tokens.length) return false;
  return tokens.every((token) => {
    const held = balances[token.mint] ?? "0";
    if (!/^\d+$/.test(held)) return false;
    if (/^0+$/.test(held)) return true;
    try {
      const needed = new Decimal(token.amount).mul(
        new Decimal(10).pow(token.decimals),
      );
      return (
        needed.isFinite() &&
        needed.gt(0) &&
        new Decimal(held).mul(ZAP_GONE_DUST_DIVISOR).lte(needed)
      );
    } catch {
      return false;
    }
  });
}

export type ZapAutoResumeDependencies = {
  now: () => number;
  /** The unlocked vault; null while it is locked. */
  vault: () => { wallet: string; grant: string } | null;
  /** The owner's switch (Ajustes); on by default. */
  enabled: () => Promise<boolean>;
  /** Global pause of the automations. */
  paused: (wallet: string) => Promise<boolean>;
  /** That pause holds the TP/SL's exits too: the owner's pause. An
   * automatic trip leaves the TP/SL selling, so the rest of an exit is
   * still resumed under it, and nothing else. Absent: as `paused`. */
  pausedExits?: (wallet: string) => Promise<boolean>;
  /** A protective exit is under way: it needs the quota more. */
  protectiveExit?: (wallet: string) => Promise<boolean>;
  operations: (wallet: string) => Promise<Operation[]>;
  children: (wallet: string, id: string) => Promise<Operation[]>;
  rule: (wallet: string, id: string) => Promise<PositionExitRule | null>;
  /** The "Retomar" button's own path. */
  reviewHash: (op: Operation) => string;
  execute: (
    id: string,
    wallet: string,
    grant: string,
    reviewHash: string,
  ) => Promise<unknown>;
  /** The wallet's token balances (mint → atomic). Absent: no Zap Out is
   * ever given up. */
  balances?: (wallet: string) => Promise<Record<string, string>>;
  /** Cancels a Zap Out given up (`onlyIf` on the exact record replaced). */
  cancel?: (
    id: string,
    wallet: string,
    options: { onlyIf: (op: Operation) => boolean },
  ) => Promise<unknown>;
  state: {
    read: (wallet: string) => Promise<ZapResumeState | null>;
    write: (wallet: string, state: ZapResumeState) => Promise<unknown>;
  };
  notify: (event: NotificationEvent) => void;
  log: (message: string) => void;
  active?: (id: string) => boolean;
};
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));
const short = (value: string) =>
  value.length > 12 ? `${value.slice(0, 4)}…${value.slice(-4)}` : value;
const tokenLines = (op: Operation) =>
  openTokens(op)
    .slice(0, 4)
    .map((token) => `Token: ${token.amount} de ${short(token.mint)}`);
const hoursText = (ms: number) =>
  ms >= 48 * 3_600_000
    ? `${Math.floor(ms / (24 * 3_600_000))} dias`
    : ms >= 3_600_000
      ? `${Math.floor(ms / 3_600_000)} h`
      : `${minutes(ms)} min`;

/** Wait before the next look while an interrupted Zap Out is still to be
 * resumed (instead of ZAP_RESUME_INTERVAL_MS), and how long after the
 * process started a locked vault is looked at again that soon. */
export const ZAP_RESUME_SOON_MS = 30_000;
const ZAP_STARTUP_MS = 5 * 60_000;

export function createZapAutoResume(d: ZapAutoResumeDependencies) {
  let busy = false;
  /** When this process started looking. A Zap Out created before it and
   * left "running" with no job here was left so by the process before this
   * one (an engine restart in the middle of its sale): nothing here can be
   * attaching to it, so it is resumed at the first look, not the second. */
  const bornAt = d.now();
  /** The next look should come soon (ZAP_RESUME_SOON_MS): an orphan waits
   * for its turn, or the vault has not opened yet right after the start. */
  let soon = false;
  /** Orphans seen at the previous look: a job being attached right now is
   * not one. */
  let orphans = new Set<string>();
  /** Zap Outs whose tokens the wallet did not hold at an earlier look (the
   * look's number): one reading alone never gives one up. */
  const absent = new Map<string, number>();
  let look = 0;
  /** One look at the wallet's paused Zap Outs. Returns what it did, for the
   * tests and the log. */
  async function tick() {
    const done = {
      resumed: [] as string[],
      waiting: [] as string[],
      /** Given up: their tokens are no longer in the wallet. */
      abandoned: [] as string[],
    };
    if (busy) return done;
    busy = true;
    look++;
    soon = false;
    try {
      const vault = d.vault();
      if (!vault && d.now() - bornAt < ZAP_STARTUP_MS) soon = true;
      // Vault locked: nothing can be signed. Global pause: no automation
      // acts, but for the TP/SL's exits under an automatic trip.
      if (!vault) return done;
      const paused = await d.paused(vault.wallet);
      if (paused && (await (d.pausedExits ?? d.paused)(vault.wallet)))
        return done;
      /** Under that automatic trip only the rest of a TP/SL exit. */
      const heldNow = (op: Operation) => paused && !op.input.exitRuleId;
      // Switched off: the owner resumes by hand, and is still told what
      // waits for him.
      const enabled = await d.enabled();
      const { wallet } = vault;
      const operations = (await d.operations(wallet)).filter(
        (op) => !!op.input.zapOut && op.wallet === wallet,
      );
      const stored = (await d.state.read(wallet)) ?? { operations: {} };
      const state: ZapResumeState = {
        operations: {},
        waiting: {},
        ...(stored.announcedAt !== undefined
          ? { announcedAt: stored.announcedAt }
          : {}),
      };
      const waiting = state.waiting!;
      // An operation that ended or was cancelled is forgotten; one that is
      // running keeps its count (it may pause again for the same reason).
      for (const op of operations) {
        if (op.cancelledAt || op.zapOut?.state === "completed") continue;
        const record = stored.operations[op.id];
        if (record) state.operations[op.id] = record;
        const wait = stored.waiting?.[op.id];
        if (wait) waiting[op.id] = wait;
      }
      const save = () => d.state.write(wallet, state);
      if (
        Object.keys(state.operations).length !==
          Object.keys(stored.operations).length ||
        Object.keys(waiting).length !== Object.keys(stored.waiting ?? {}).length
      )
        await save();
      /** This Zap Out waits for the owner: told once it has waited
       * ZAP_OWNER_NOTICE_AFTER_MS, then once a day (per reason). */
      const waitsForOwner = async (op: Operation, detail: string) => {
        const now = d.now();
        const key = zapPauseKey([detail]);
        const before = waiting[op.id];
        const record: ZapWaitingRecord =
          before?.key === key ? before : { key, since: before?.since ?? now };
        waiting[op.id] = record;
        const due =
          now - record.since >= ZAP_OWNER_NOTICE_AFTER_MS &&
          now - (record.noticeAt ?? -Infinity) >= ZAP_OWNER_NOTICE_MS;
        if (due) {
          record.noticeAt = now;
          d.notify({
            type: "operation-attention",
            level: "warning",
            wallet,
            pool: op.input.pool,
            position: op.input.position,
            title: `Zap Out parado: precisa de você (${short(op.id)})`,
            details: [
              `Motivo: ${detail}`,
              ...tokenLines(op),
              `Parado há ${hoursText(now - record.since)}. Ele não é retomado sozinho, e a varredura não vende o token enquanto o Zap Out estiver aberto.`,
              "O que fazer: abra a operação e use ▶️ Retomar ou 💱 Revisar conversões; cancelar a operação libera o token para a varredura.",
            ],
            subject: `zap-owner:${op.id}`,
            operation: { id: op.id, zapOut: true, zapPaused: true },
          });
        }
        if (due || before !== record) await save();
      };
      const settle = async (op: Operation) => {
        if (!waiting[op.id]) return;
        delete waiting[op.id];
        await save();
      };
      const seen = orphans;
      const gone = new Map<string, boolean>();
      const rules = new Map<string, PositionExitRule | null>();
      // Only of an exit still to end: the history is not read rule by rule.
      for (const op of operations)
        if (
          op.input.exitRuleId &&
          !op.cancelledAt &&
          op.status === "completed" &&
          op.zapOut?.state !== "completed"
        ) {
          const rule = await d.rule(wallet, op.input.exitRuleId);
          rules.set(op.id, rule);
          gone.set(op.id, zapRuleGone(op, rule));
        }
      orphans = new Set(
        operations
          .filter((op) => zapOutOrphaned(op, d.active, gone.get(op.id)))
          .map((op) => op.id),
      );
      // Forgotten with its operation (ended, cancelled).
      const open = new Set(
        operations
          .filter((op) => !op.cancelledAt && op.zapOut?.state !== "completed")
          .map((op) => op.id),
      );
      for (const id of absent.keys()) if (!open.has(id)) absent.delete(id);
      /** The wallet's balances, read once per look; undefined: unreadable. */
      let wallet$: Promise<Record<string, string> | undefined> | undefined;
      const walletBalances = () =>
        (wallet$ ??= d.balances!(wallet).catch(
          (error) => (
            logSwallowed("zap-out-auto-resume:walletBalances", error),
            undefined
          ),
        ));
      /** Whether the wallet no longer holds what `op` sells. `first`: so it
       * reads now, to be confirmed by another reading at another look (one
       * reading may be a node behind, or a balance on its way back).
       * `confirmed`: two looks agree. Unreadable is not absent, and it does
       * not confirm an absence either: only a reading that finds the token
       * forgets one. */
      const tokensGone = async (
        op: Operation,
        /** What counts as gone: less than it sells (the ones it resumes),
         * or zero and dust only (the ones that wait for the owner). */
        absentFrom: typeof zapOutTokensGone = zapOutTokensGone,
      ) => {
        const balances = await walletBalances();
        const gone = !!balances && absentFrom(op, balances);
        if (balances && !gone) absent.delete(op.id);
        if (!gone) return "no" as const;
        const before = absent.get(op.id);
        if (before === undefined || before >= look) {
          absent.set(op.id, look);
          return "first" as const;
        }
        return "confirmed" as const;
      };
      /** Gives up a Zap Out whose tokens are gone: cancelled only as the
       * idle record it is, said once. False: something moved meanwhile. */
      const giveUp = async (op: Operation, details: string[], log: string) => {
        absent.delete(op.id);
        const idle = (o: Operation) =>
          !o.cancelledAt &&
          o.zapOut?.state !== "completed" &&
          o.recovery?.state !== "running" &&
          !(d.active ?? recoveryJobActive)(o.id) &&
          ![...o.steps, ...(o.previousAttempts ?? [])].some(liveSignature);
        const after = (await d.cancel!(op.id, wallet, {
          onlyIf: idle,
        })) as Operation | null | undefined;
        if (!after?.cancelledAt) return false;
        done.abandoned.push(op.id);
        delete state.operations[op.id];
        delete waiting[op.id];
        await save();
        d.notify({
          type: "operation-attention",
          level: "warning",
          wallet,
          pool: op.input.pool,
          position: op.input.position,
          title: `Zap Out encerrado sem vender: o token não está mais na carteira (${short(op.id)})`,
          details: [...tokenLines(op), ...details],
          subject: `zap-zombie:${op.id}`,
        });
        d.log(`[zap-out] ${op.id} encerrado sem vender: ${log}.`);
        return true;
      };
      const judge = async (op: Operation) => {
        const rule = rules.get(op.id) ?? null;
        // Cheap checks first: the children are read only for a candidate.
        const verdict = zapResumeVerdict(op, { rule, active: d.active });
        return verdict.resume
          ? zapResumeVerdict(op, {
              rule,
              children: await d.children(wallet, op.id),
              active: d.active,
            })
          : verdict;
      };
      // The first look at this wallet (the version that brought the
      // automatic resume has just started): the Zap Outs already paused are
      // older than it, so the owner is told which ones it will resume and
      // which ones wait for him BEFORE the first is resumed. Nothing is
      // resumed at this look. Under a global pause it waits for its end.
      if (state.announcedAt === undefined && paused) return done;
      if (state.announcedAt === undefined) {
        const resuming: string[] = [];
        const held: string[] = [];
        const ending: string[] = [];
        for (const op of operations) {
          const verdict = await judge(op);
          const line = (reason: string | undefined) =>
            `• ${short(op.id)}: ${
              openTokens(op)
                .slice(0, 3)
                .map((token) => `${token.amount} de ${short(token.mint)}`)
                .join(", ") || "tokens a conferir"
            }${reason ? ` (${reason.slice(0, 140)})` : ""}`;
          if (verdict.resume && enabled)
            resuming.push(line(verdict.reasons[0]));
          else if (verdict.resume)
            held.push(line("a retomada automática está desligada em Ajustes"));
          else if (
            // Nothing for the owner to confirm: its token left the wallet.
            // This reading is the first of the two that give it up.
            enabled &&
            d.balances &&
            d.cancel &&
            zapWaitGivenUpWhenGone(verdict) &&
            (await tokensGone(op, zapOutTokensLeftWallet)) !== "no"
          )
            ending.push(line(verdict.detail));
          else if (zapWaitsForOwner(verdict)) held.push(line(verdict.detail));
        }
        state.announcedAt = d.now();
        await save();
        if (resuming.length || held.length || ending.length) {
          const some = (lines: string[]) => [
            ...lines.slice(0, ZAP_FIRST_NOTICE_LINES),
            ...(lines.length > ZAP_FIRST_NOTICE_LINES
              ? [`… e mais ${lines.length - ZAP_FIRST_NOTICE_LINES}.`]
              : []),
          ];
          d.notify({
            type: "operation-attention",
            level: "warning",
            wallet,
            title: "Retomada automática de Zap Out: o que ela vai fazer",
            details: [
              "A retomada automática de Zap Out pausado começou a valer nesta carteira. Nada foi retomado ainda.",
              ...(resuming.length
                ? [
                    `Vou retomar sozinha, a partir da próxima verificação (~${minutes(ZAP_RESUME_INTERVAL_MS)} min), um por vez (${resuming.length}):`,
                    ...some(resuming),
                  ]
                : ["Nenhum Zap Out pausado será retomado sozinho agora."]),
              ...(held.length
                ? [
                    `Ficam esperando você, não são retomados sozinhos (${held.length}):`,
                    ...some(held),
                  ]
                : []),
              ...(ending.length
                ? [
                    `Não esperam você: o token não está mais na carteira. Se a próxima verificação confirmar, encerro sem vender (cancelo a conversão) e aviso (${ending.length}):`,
                    ...some(ending),
                  ]
                : []),
              "Para impedir uma retomada: cancele a operação ou pause o token antes disso, ou desligue a retomada automática em Ajustes. Para vender um que espera você: abra a operação e use ▶️ Retomar.",
            ],
            subject: `zap-resume-first:${wallet}`,
          });
          d.log(
            `[zap-out] Primeira verificação: ${resuming.length} a retomar, ${held.length} esperando o dono, ${ending.length} sem o token na carteira. Nada retomado nesta verificação.`,
          );
          return done;
        }
      }
      let protective: boolean | undefined;
      let attempted = false;
      for (const op of operations) {
        if (heldNow(op)) continue;
        const leftByRestart =
          orphans.has(op.id) && Date.parse(op.createdAt) < bornAt;
        if (orphans.has(op.id) && !seen.has(op.id) && !leftByRestart) {
          soon = true;
          continue;
        }
        const verdict = await judge(op);
        if (!verdict.resume) {
          // It waits for the owner, who has nothing left to confirm: its
          // token left the wallet (zero or dust: sold some other way). With
          // part of it still there it goes on waiting for him. Given up as
          // the ones it resumes are, on two readings.
          if (
            enabled &&
            d.balances &&
            d.cancel &&
            zapWaitGivenUpWhenGone(verdict)
          ) {
            const gone = await tokensGone(op, zapOutTokensLeftWallet);
            // Not told "precisa de você" between the two readings.
            if (gone === "first") continue;
            // One operation per look: this one is ended by the next look
            // (the reading stays confirmed), and not told "precisa de
            // você" while it waits its turn either.
            if (gone === "confirmed" && attempted) continue;
            if (gone === "confirmed") {
              // Its conversions are read only now: none may still confirm.
              const sure = zapResumeVerdict(op, {
                rule: rules.get(op.id) ?? null,
                children: await d.children(wallet, op.id),
                active: d.active,
              });
              if (zapWaitGivenUpWhenGone(sure)) {
                attempted = true;
                const reason =
                  verdict.detail ||
                  (verdict.why === "owner"
                    ? "pausado por você"
                    : "precisa de uma revisão sua");
                await giveUp(
                  op,
                  [
                    `Motivo da pausa: ${reason}`,
                    `Ele esperava você, mas o token saiu da carteira (vendido ou movido por fora): saldo zero, ou só poeira (até ${100 / ZAP_GONE_DUST_DIVISOR}% do que este Zap Out venderia), em duas verificações. Não há o que retomar.`,
                    "Cancelei a conversão: nada mais será vendido por ela. Se sobrou algum saldo desse token, a varredura passa a cuidar dele.",
                  ],
                  "esperava o dono e o token está fora da carteira",
                );
                continue;
              }
            }
          }
          if (zapWaitsForOwner(verdict))
            await waitsForOwner(
              op,
              verdict.detail ||
                (verdict.why === "owner"
                  ? "pausado por você"
                  : "precisa de uma revisão sua"),
            );
          else await settle(op);
          continue;
        }
        if (!enabled) {
          await waitsForOwner(
            op,
            `a retomada automática está desligada em Ajustes${verdict.reasons[0] ? ` (${verdict.reasons[0]})` : ""}`,
          );
          continue;
        }
        const now = d.now();
        const record = state.operations[op.id];
        const { key, failures, nextAt } = zapResumeSchedule(
          op,
          verdict.reasons,
          record,
        );
        // The path itself refused the last attempt for something only the
        // owner solves: nothing more until the pause changes.
        if (
          record?.refusal &&
          failures > 0 &&
          zapPauseNeedsOwner(record.refusal)
        ) {
          await waitsForOwner(op, record.refusal);
          continue;
        }
        await settle(op);
        const due = now >= nextAt;
        // It paused again for the reason of the last attempt: said once an
        // hour at most, with the reason and when it tries next.
        if (
          record &&
          failures > 0 &&
          now - (record.lastNoticeAt ?? 0) >= ZAP_RESUME_NOTICE_MS
        ) {
          const wait = due
            ? zapResumeBackoffMs(failures + 1)
            : Math.max(0, nextAt - now);
          d.notify({
            type: "operation-attention",
            level: "warning",
            wallet,
            pool: op.input.pool,
            position: op.input.position,
            title: `Zap Out pausado: continuo tentando (${short(op.id)})`,
            details: [
              ...verdict.reasons.map((reason) => `Motivo: ${reason}`),
              ...(record.refusal ? [`Recusa: ${record.refusal}`] : []),
              `Tentativas seguidas com o mesmo motivo: ${failures}. ${due ? "Tentando de novo agora; depois," : "Próxima"} em ~${minutes(wait)} min.`,
              "Os tokens ficam na carteira e a varredura não os vende. Para parar, cancele ou pause a operação.",
            ],
            subject: `zap-resume:${op.id}`,
          });
          record.lastNoticeAt = now;
          await save();
        }
        // One operation per look: the others wait for the next one (soon,
        // for one a restart interrupted).
        if (!due || attempted) {
          if (due && orphans.has(op.id)) soon = true;
          done.waiting.push(op.id);
          continue;
        }
        // Never beside a protective exit: its sale needs the quota more.
        protective ??= !!(await d.protectiveExit?.(wallet));
        if (protective) {
          done.waiting.push(op.id);
          continue;
        }
        // Still unlocked and still allowed right before acting: the reads
        // above took their time.
        const current = d.vault();
        if (
          !current ||
          current.wallet !== wallet ||
          ((await d.paused(wallet)) &&
            (!op.input.exitRuleId ||
              (await (d.pausedExits ?? d.paused)(wallet)))) ||
          !(await d.enabled())
        )
          return done;
        // It keeps pausing for the same reason and the wallet no longer
        // holds what it sells (sold some other way): another try changes
        // nothing, for ever. Given up, said once, and cancelled so that no
        // sweep waits for it.
        if (failures >= ZAP_ZOMBIE_FAILURES && d.balances && d.cancel) {
          const gone = await tokensGone(op);
          if (gone === "first") {
            // No attempt at this look, so the next look reads again.
            done.waiting.push(op.id);
            continue;
          }
          if (gone === "confirmed") {
            attempted = true;
            // False: something moved meanwhile, the next look decides again.
            await giveUp(
              op,
              [
                ...verdict.reasons.map((reason) => `Motivo: ${reason}`),
                `Foram ${failures} tentativas seguidas com o mesmo motivo, e a carteira tem menos do token do que este Zap Out precisa vender (vendido ou movido por fora).`,
                "Parei de tentar e cancelei a conversão: nada mais será vendido por ela. Se sobrou algum saldo desse token, a varredura passa a cuidar dele.",
              ],
              `token fora da carteira após ${failures} tentativas`,
            );
            continue;
          }
        }
        // Recorded BEFORE the attempt: a crash or a restart in the middle
        // still counts it, so nothing is retried in a loop.
        state.operations[op.id] = {
          key,
          completed: completedCount(op),
          failures: failures + 1,
          lastAttemptAt: now,
          ...(record?.lastNoticeAt !== undefined && failures > 0
            ? { lastNoticeAt: record.lastNoticeAt }
            : {}),
        };
        await save();
        attempted = true;
        try {
          await d.execute(op.id, wallet, current.grant, d.reviewHash(op));
          done.resumed.push(op.id);
          d.log(
            `[zap-out] Retomada automática de ${op.id} (tentativa ${failures + 1}).`,
          );
        } catch (error) {
          // The path itself refused (a lock, a proof still missing): the
          // attempt counts, the next one waits its turn.
          const refusal = (
            error instanceof Error ? error.message : String(error)
          ).slice(0, 300);
          state.operations[op.id].refusal = refusal;
          await save();
          d.log(
            `[zap-out] Retomada automática de ${op.id} recusada: ${refusal}`,
          );
        }
      }
      return done;
    } finally {
      busy = false;
    }
  }
  return {
    tick,
    /** Wait before the next look. */
    nextDelay: () => (soon ? ZAP_RESUME_SOON_MS : ZAP_RESUME_INTERVAL_MS),
  };
}
