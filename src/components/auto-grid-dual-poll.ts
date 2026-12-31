"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/terminal-api";
import type { DualRuleView } from "@/lib/auto-grid-dual-control";
import { pollRules, type RulesRead } from "@/lib/rules-read";
import { createPoll, usePoll, type Poll, type PollEnv } from "./shared-poll";

/** What the panel reads of the Auto Grid dual, every 10 s while the tab is
 * visible: the switch (off = the panel shows nothing of the dual) and, when
 * it is on, the wallet's rules, both in ONE GET (a read that worked is not a
 * line of the system log; a periodic POST would be). Without a vault wallet
 * (`wallet()` undefined) nothing is asked at all. */
export type DualPollData = { enabled: boolean; rules: DualRuleView[] };

export const createDualPoll = (
  env?: PollEnv,
  wallet: () => string | undefined = () => "wallet",
): Poll<DualPollData> =>
  createPoll<DualPollData>(
    async (signal) => {
      if (!wallet()) return { enabled: false, rules: [] };
      const world = await api<{ enabled: boolean; rules?: DualRuleView[] }>(
        "auto-grid-dual-world?rules=1",
        undefined,
        signal,
      );
      return world.enabled
        ? { enabled: true, rules: world.rules ?? [] }
        : { enabled: false, rules: [] };
    },
    10_000,
    env,
  );

/** The body of a control request (the engine route's, without the wallet). */
export type DualRequest =
  | {
      action: "direction";
      position: string;
      side: "up" | "down";
      follow: boolean;
    }
  | { action: "settings"; position: string; settings: Record<string, unknown> }
  | {
      action: "auto-rebalance";
      position: string;
      enabled: boolean;
      triggerPercent?: number;
    }
  | { action: "pause" | "resume" | "end"; position: string }
  | {
      action: "rebalance-preview";
      position: string;
      shape?: { kind: string; bidaskPercent?: number };
    }
  | {
      action: "rebalance";
      position: string;
      previewActive: number;
      shape?: { kind: string; bidaskPercent?: number };
    };

export type DualRun = <T = Record<string, unknown>>(
  request: DualRequest,
) => Promise<{ ok: true; data: T } | { ok: false; message: string }>;

/** The rules of the Auto Grid dual and the way to command them. While the
 * wallet is not connected or the switch is off, nothing is listed. A command
 * holds the polling (a read that started before it never undoes it) and the
 * list is read again when it ends. */
export function useAutoGridDual(wallet: string | undefined) {
  const current = useRef(wallet);
  current.current = wallet;
  const [poll] = useState(() =>
    createDualPoll(undefined, () => current.current),
  );
  const state = usePoll(poll);
  useEffect(() => poll.setKey(wallet ?? ""), [poll, wallet]);
  const run: DualRun = async (request) => {
    try {
      const data = await poll.mutate(() =>
        api<Record<string, unknown>>("auto-grid-dual", request),
      );
      return { ok: true, data } as never;
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof Error
            ? error.message
            : "Não foi possível concluir o pedido do Auto Grid dual.",
      };
    }
  };
  return {
    ...dualViewOf(wallet, state.data),
    /** Nothing is asked without a vault wallet: nothing is missing either. */
    read: wallet ? pollRules(state) : ({ kind: "fresh" } as RulesRead),
    run,
    refresh: poll.refresh,
  };
}

/** What the screens see of a read: nothing at all (no switch, no rules) while
 * the dual is off, no wallet is connected or no read has come yet. */
export function dualViewOf(
  wallet: string | undefined,
  data: DualPollData | undefined,
): { enabled: boolean; rules: DualRuleView[] } {
  return wallet && data?.enabled
    ? { enabled: true, rules: data.rules }
    : { enabled: false, rules: [] };
}
