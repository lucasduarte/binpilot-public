"use client";
import { isExitActive, isFollowActive } from "@/lib/rule-state";
import { api } from "@/lib/terminal-api";
import type {
  PositionExitRule,
  RangeFollowRule,
  ServiceJobStatus,
  ServicesSnapshot,
} from "@/lib/types";
import {
  exitMonitor,
  followMonitor,
  type MonitorState,
} from "@/lib/rules-read";
import { createPoll, type Poll, type PollEnv } from "./shared-poll";

/** The engine's services snapshot, read every 5 s while visible and shared
 * by the TP/SL dock, the Serviços tab and the positions' rules. */
export const createServicesPoll = (env?: PollEnv): Poll<ServicesSnapshot> =>
  createPoll<ServicesSnapshot>(
    (signal) => api<ServicesSnapshot>("services", undefined, signal),
    5000,
    env,
  );

const watched = <R extends RangeFollowRule | PositionExitRule>(
  rule: R,
  monitor?: MonitorState,
): R => (monitor ? { ...rule, monitor } : rule);
const followActive = (rule: RangeFollowRule) => isFollowActive(rule);
const exitActive = (rule: PositionExitRule) => isExitActive(rule);

/** The rules as GET range-follow / position-exit list them (same store
 * read and filters as the snapshot): an enabled rule without a running job
 * is shown paused / waiting for the vault. */
export function servicesRules(
  snapshot?: ServicesSnapshot,
  now = Date.now(),
): {
  followers: RangeFollowRule[];
  exits: PositionExitRule[];
  /** The priority fee a new TP/SL is born with (the bot's Ajustes). */
  newExitFeeLamports?: number;
} {
  return {
    ...(snapshot?.newExitPriorityFeeLamports !== undefined
      ? { newExitFeeLamports: snapshot.newExitPriorityFeeLamports }
      : {}),
    followers: (snapshot?.followers ?? []).map(({ rule, job }) =>
      followActive(rule) && !job.attached
        ? {
            ...rule,
            state: "paused" as const,
            message:
              "Servidor reiniciado ou sessão encerrada. Desbloqueie o cofre e retome o acompanhamento.",
          }
        : watched(rule, followMonitor(rule, job, now)),
    ),
    exits: (snapshot?.exits ?? []).map(({ rule, job }) =>
      exitActive(rule) && !job.attached
        ? {
            ...rule,
            runtimeWaiting: true,
            message:
              "TP/SL habilitado. Aguardando o cofre; a retomada é automática após desbloquear.",
          }
        : watched(rule, exitMonitor(rule, job, now)),
    ),
  };
}

/** A command's returned rule, applied to the snapshot until the next read
 * (the engine attached or detached its job when it answered). */
export function withRule(
  snapshot: ServicesSnapshot | undefined,
  kind: "follow" | "exit",
  rule: RangeFollowRule | PositionExitRule,
): ServicesSnapshot | undefined {
  if (!snapshot) return snapshot;
  const job = (previous?: ServiceJobStatus): ServiceJobStatus => ({
    busy: false,
    errors: 0,
    ...previous,
    attached:
      kind === "follow"
        ? followActive(rule as RangeFollowRule)
        : exitActive(rule as PositionExitRule),
  });
  if (kind === "follow") {
    const previous = snapshot.followers.find((f) => f.rule.id === rule.id);
    return {
      ...snapshot,
      followers: [
        { rule: rule as RangeFollowRule, job: job(previous?.job) },
        ...snapshot.followers.filter((f) => f.rule.id !== rule.id),
      ],
    };
  }
  const previous = snapshot.exits.find((f) => f.rule.id === rule.id);
  return {
    ...snapshot,
    exits: [
      { rule: rule as PositionExitRule, job: job(previous?.job) },
      ...snapshot.exits.filter((f) => f.rule.id !== rule.id),
    ],
  };
}
