"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { terminalFetch } from "@/lib/browser-key";
import { formatNumber } from "@/lib/display-format";
import { useState } from "react";
import type { ConnectionHealth } from "@/lib/connection-health";
/** Only a missing/locked session asks for the unlock; any other failure
 * (502 provider, 500, 4xx domain error) shows the server's own message. */
export function connectionsHealthError(status: number, body: unknown) {
  if (status === 401 || status === 403)
    return "Abra o cofre para consultar as conexões.";
  const text =
    body && typeof body === "object" && "error" in body
      ? (body as { error?: unknown }).error
      : undefined;
  return typeof text === "string" && text.trim()
    ? text.trim().slice(0, 300)
    : `Conexões indisponíveis (HTTP ${status}). Tente novamente.`;
}
/** What the RPC line says: its latency, no answer, or that the primary is
 * out and the reads are served by a backup (the latency is not its own). */
export function rpcHealthLabel(rpc: ConnectionHealth["rpc"]) {
  if (rpc.onBackup) return "Sem resposta · lendo pelo reserva";
  return rpc.ok ? `${rpc.latencyMs} ms` : "Sem resposta";
}
export function ConnectionsHealth() {
  const [health, setHealth] = useState<ConnectionHealth>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function check() {
    setBusy(true);
    setError("");
    try {
      const response = await terminalFetch("/api/terminal/diagnostics", {
        cache: "no-store",
      });
      if (!response.ok)
        throw new Error(
          connectionsHealthError(
            response.status,
            await response.json().catch(() => null),
          ),
        );
      setHealth(await response.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Conexões indisponíveis.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="connections-health">
      <div className="section-heading">
        <h3>{uiText("Saúde das conexões")}</h3>
        <button
          type="button"
          className="button small"
          disabled={busy}
          onClick={() => void check()}
        >
          {busy ? uiText("Consultando…") : uiText("Verificar conexões")}
        </button>
      </div>
      {error && <p role="alert">{uiText(error)}</p>}
      {health && (
        <>
          <div className="health-grid">
            <div>
              <small>
                {uiText("RPC ·")} {uiText(health.rpc.host)}
              </small>
              <strong
                className={
                  health.rpc.ok && !health.rpc.onBackup ? "" : "amber-text"
                }
                title={
                  health.rpc.onBackup
                    ? uiText(
                        "O RPC principal não responde: as leituras estão no RPC reserva. Os envios continuam indo para o principal.",
                      )
                    : undefined
                }
              >
                {uiText(rpcHealthLabel(health.rpc))}
              </strong>
              <small>
                {uiText("Slot")}{" "}
                {uiText(
                  (health.rpc.slot == null
                    ? ""
                    : formatNumber(health.rpc.slot)) || "indisponível",
                )}
              </small>
            </div>
            <div>
              <small>{uiText("Jupiter · preço SOL")}</small>
              <strong>
                {!health.jupiter.configured
                  ? uiText("Chave ausente")
                  : !health.jupiter.ok
                    ? uiText("Indisponível")
                    : health.jupiter.fresh
                      ? uiText("Preço recente")
                      : uiText("Preço sem validade confirmada")}
              </strong>
              <small>
                {health.jupiter.ok
                  ? uiText(`${health.jupiter.latencyMs} ms`)
                  : "—"}
              </small>
            </div>
            <div>
              <small>
                {uiText("Jito ·")} {uiText(health.jito.region)}
              </small>
              <strong>
                {health.jito.selected
                  ? uiText("Selecionado")
                  : uiText("Não selecionado")}
              </strong>
              <small>
                {health.jito.bundleConfigured
                  ? uiText("Simulação de bundle: sim")
                  : uiText("Simulação de bundle: não")}
              </small>
            </div>
            <div>
              <small>{uiText("WebSocket · assinaturas")}</small>
              <strong>
                {uiText(health.websocket.activeSubscriptions)}{" "}
                {uiText("em observação")}
              </strong>
              <small>
                {health.websocket.lastConfirmedAt
                  ? uiText(
                      `Última confirmação ${new Date(health.websocket.lastConfirmedAt).toLocaleTimeString(uiLocale())}`,
                    )
                  : "—"}
              </small>
            </div>
          </div>
          <small>
            {uiText("Consulta")}{" "}
            {new Date(health.checkedAt).toLocaleTimeString(uiLocale())}
          </small>
        </>
      )}
    </section>
  );
}
