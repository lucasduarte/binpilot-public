"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { formatNumber } from "@/lib/display-format";

import { useEffect, useState } from "react";
import { api } from "@/lib/terminal-api";
import type { rpcSchedulerStatus } from "@/lib/rpc-scheduler";
import type { V1SampleStatus } from "@/lib/transaction-v1-sample";
type Status = ReturnType<typeof rpcSchedulerStatus>;

export function RpcDiagnostics() {
  const [status, setStatus] = useState<Status>();
  const [sample, setSample] = useState<V1SampleStatus>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden || controller.signal.aborted) return;
      pending = true;
      try {
        const response = await api<{ rpc: Status; v1Sample?: V1SampleStatus }>(
          "rpc-status",
          undefined,
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setStatus(response.rpc);
          setSample(response.v1Sample);
          setError(false);
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 10000);
    const visible = () => void refresh();
    document.addEventListener("visibilitychange", visible);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
  return (
    <section className="rpc-diagnostics" aria-label={uiText("Pressão do RPC")}>
      <h4>{uiText("RPC · servidor atual")}</h4>
      {error ? (
        <p role="status">
          {uiText("Não foi possível atualizar os contadores.")}
        </p>
      ) : status === undefined ? (
        <p>{uiText("Carregando contadores…")}</p>
      ) : !status ? (
        <p>{uiText("Sem chamadas RPC.")}</p>
      ) : (
        <>
          <p>
            {uiText(status.active)} {uiText("em andamento ·")}{" "}
            {uiText(status.queued)} {uiText("na fila · intervalo")}{" "}
            {uiText(status.intervalMs)} {uiText("ms")}
          </p>
          <p>
            {uiText("Últimos 5 min:")} {uiText(status.recentRequests)}{" "}
            {uiText("chamadas ·")}{" "}
            <strong>
              {uiText(status.recentRateLimits)} {uiText("erros 429")}
            </strong>
            {status.recentRequests > 0
              ? uiText(
                  ` (${formatNumber((100 * status.recentRateLimits) / status.recentRequests, { maximumFractionDigits: 1 })}%)`,
                )
              : ""}
          </p>
          <p>
            {uiText("Desde")}{" "}
            {new Date(status.startedAt).toLocaleTimeString(uiLocale())}:{" "}
            {uiText(status.requests)} {uiText("chamadas ·")}{" "}
            {uiText(status.rateLimits)} {uiText("erros 429")}
            {status.requests > 0
              ? uiText(
                  ` · fila média ${Math.round(status.queueMs / status.requests)} ms`,
                )
              : ""}
          </p>
          {status.cooldownMs > 0 && (
            <p>
              {uiText("Limite do provedor: aguardando")}{" "}
              {Math.ceil(status.cooldownMs / 1000)} {uiText("s.")}
            </p>
          )}
        </>
      )}
      {sample && !error && (
        <p>
          <strong>{uiText("Simulações V1 desde o início do motor")}</strong>
          <br />
          {uiText(
            `${sample.simulated} planos simulados · ${sample.failed} indisponíveis · ${sample.skipped} ignorados`,
          )}
          {sample.running && uiText(" · simulando")}
          {sample.simulated > 0 && (
            <>
              <br />
              {uiText(
                `Média por plano · formato antigo ${formatNumber(
                  Math.round(sample.planBytes / sample.simulated),
                )} bytes em ${formatNumber(sample.steps / sample.simulated, {
                  maximumFractionDigits: 1,
                })} transações · V1 ${formatNumber(
                  Math.round(sample.previewBytes / sample.simulated),
                )} bytes`,
              )}
            </>
          )}
        </p>
      )}
    </section>
  );
}
