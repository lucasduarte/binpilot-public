"use client";

import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import type { rpcSchedulerStatus } from "@/lib/rpc-scheduler";
import { api } from "@/lib/terminal-api";

type Status = ReturnType<typeof rpcSchedulerStatus>;

/** Up to this a request is quick; above SLOW_MS the bot feels it. */
export const QUICK_MS = 400;
export const SLOW_MS = 1200;

/** What the top bar's RPC chip says, from the scheduler's status (the
 * median of the bot's real requests of the last 5 minutes, rpc-scheduler.ts):
 * its words, its tone and its tooltip. Undefined: nothing to show (no
 * status, no request in 5 minutes). */
export function rpcLatencyView(status: Status | undefined) {
  if (!status) return undefined;
  const ms = status.recentLatencyMs;
  const limited = status.recentRateLimits > 0 || status.cooldownMs > 0;
  const failed = status.recentFailures ?? 0;
  if (ms === undefined) {
    if (!failed) return undefined;
    return {
      text: "RPC sem resposta",
      tone: "bad" as const,
      title: `${failed} ${failed === 1 ? "chamada ao RPC falhou" : "chamadas ao RPC falharam"} nos últimos 5 min e nenhuma respondeu.`,
    };
  }
  const tone =
    ms > SLOW_MS || failed > 0
      ? ("bad" as const)
      : ms > QUICK_MS || limited
        ? ("slow" as const)
        : ("ok" as const);
  const notes = [
    `Latência do RPC: mediana de ${status.recentRequests} chamadas reais do bot nos últimos 5 min (nenhum ping extra).`,
    limited
      ? `Limite de taxa atingido ${status.recentRateLimits}× em 5 min: o bot está espaçando as chamadas.`
      : "",
    failed ? `${failed} falha${failed === 1 ? "" : "s"} em 5 min.` : "",
  ].filter(Boolean);
  return {
    text: `RPC ${ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`}`,
    tone,
    title: notes.join(" "),
  };
}

/** The top bar's RPC chip: read every 15 s while the page is visible. A
 * session that cannot read it (not on this machine) shows nothing. */
export function RpcLatencyChip({ onOpen }: { onOpen?: () => void }) {
  const [status, setStatus] = useState<Status>();
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden || controller.signal.aborted) return;
      pending = true;
      try {
        const response = await api<{ rpc: Status }>(
          "rpc-status",
          undefined,
          controller.signal,
        );
        if (!controller.signal.aborted) setStatus(response.rpc);
      } catch {
        if (!controller.signal.aborted) setStatus(undefined);
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    const visible = () => void refresh();
    document.addEventListener("visibilitychange", visible);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
  const view = rpcLatencyView(status);
  if (!view) return null;
  return (
    <button
      type="button"
      className={`rpc-latency-chip is-${view.tone}`}
      title={uiText(view.title)}
      aria-label={uiText(`${view.text}. ${view.title}`)}
      onClick={onOpen}
    >
      <span className="status-dot" aria-hidden="true" />
      {uiText(view.text)}
    </button>
  );
}
