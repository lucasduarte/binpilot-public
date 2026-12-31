import { clockText } from "./data-age";
import { isFollowActive } from "./rule-state";
import { followerStatus, serviceStatus } from "./service-status";
import type {
  PositionExitRule,
  RangeFollowRule,
  ServiceJobStatus,
} from "./types";

/** What the screen knows of a set of rules: a TP/SL is never said to be off
 * because its read did not come.
 * - `reading`: no answer yet; - `failed`: none, and the last try failed;
 * - `partial`: the rules came, the Auto Grid dual's did not;
 * - `stale`: nothing newer than `at` for a while (one failed read of the
 *   5 s ones says nothing). */
export type RulesRead =
  | { kind: "reading" | "failed" | "partial" | "fresh" }
  | { kind: "stale"; at: number };

export const RULES_STALE_MS = 30_000;

export function pollRules(
  state: { data?: unknown; at?: number; checkedAt?: number; error?: string },
  staleMs = RULES_STALE_MS,
): RulesRead {
  if (state.data === undefined)
    return { kind: state.error ? "failed" : "reading" };
  return state.error &&
    state.at !== undefined &&
    (state.checkedAt ?? state.at) - state.at > staleMs
    ? { kind: "stale", at: state.at }
    : { kind: "fresh" };
}

/** The rules of the engine and the Auto Grid dual's, as one: what a card can
 * say of its automations. */
export function cardRules(services: RulesRead, dual: RulesRead): RulesRead {
  if (services.kind === "reading" || services.kind === "failed")
    return services;
  if (dual.kind === "reading") return dual;
  if (dual.kind === "failed") return { kind: "partial" };
  const old = [services, dual].flatMap((r) =>
    r.kind === "stale" ? [r.at] : [],
  );
  return old.length
    ? { kind: "stale", at: Math.min(...old) }
    : { kind: "fresh" };
}

/** Nothing can be said of the rules, so no control of them is offered. */
export const rulesUnread = (read?: RulesRead) =>
  read?.kind === "reading" || read?.kind === "failed";

/** What to add to what is said of the rules: since when nothing new came,
 * or what is missing. */
export function rulesNote(read: RulesRead | undefined, now: number): string[] {
  if (read?.kind === "stale")
    return [`sem atualização desde ${clockText(read.at, now || read.at)}`];
  if (read?.kind === "partial") return ["não consegui ler o Auto Grid dual"];
  return [];
}

/** How the check of a rule that is on goes: `late` when it has not run for
 * longer than its slowest wait, `retrying` after two errors in a row (one
 * comes and goes). */
export type MonitorState = "late" | "retrying";

const stateOf = (label: string, job: ServiceJobStatus) =>
  label === "Verificação atrasada"
    ? ("late" as const)
    : label === "Tentando novamente" && job.errors >= 2
      ? ("retrying" as const)
      : undefined;
export const followMonitor = (
  rule: RangeFollowRule,
  job: ServiceJobStatus,
  now: number,
): MonitorState | undefined =>
  isFollowActive(rule)
    ? stateOf(followerStatus(rule, job, true, now).label, job)
    : undefined;
export const exitMonitor = (
  rule: PositionExitRule,
  job: ServiceJobStatus,
  now: number,
): MonitorState | undefined =>
  stateOf(serviceStatus(rule.state, job, true, now).label, job);
export const monitorText = (monitor?: MonitorState) =>
  monitor === "late"
    ? "verificação atrasada"
    : monitor === "retrying"
      ? "tentando novamente"
      : "";
