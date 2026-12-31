"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { useCallback, useEffect, useState } from "react";
import { Gauge, Warning } from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import type { RpcCreditsView } from "@/lib/rpc-credits";
import { daysText } from "@/lib/rpc-credits-model";
import type { ReadState } from "@/lib/data-age";
import { DataAge, useAgeKind } from "./data-age";

/** RPC credits on the panel (rpc-credits.ts): the red banner on every page
 * while the credits are about to end or the RPC refuses calls, and the
 * Sistema card with the use per day, the credits left and their settings. */

const POLL_MS = 2 * 60_000;
const whole = (value: number) =>
  Math.round(value).toLocaleString("en-US", { maximumFractionDigits: 0 });

function useRpcCredits(pollMs = POLL_MS) {
  const [view, setView] = useState<RpcCreditsView | null>();
  const [failed, setFailed] = useState(false);
  /** When the numbers on screen were read, by this machine's clock. */
  const [readAt, setReadAt] = useState<number>();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden || controller.signal.aborted) return;
      pending = true;
      try {
        const response = await api<{ credits: RpcCreditsView | null }>(
          "rpc-credits",
          undefined,
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setView(response.credits);
          setReadAt(Date.now());
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), pollMs);
    const visible = () => void refresh();
    document.addEventListener("visibilitychange", visible);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [pollMs, tick]);
  const reload = useCallback(() => setTick((value) => value + 1), []);
  return {
    view,
    failed,
    reload,
    read: {
      ...(readAt !== undefined ? { at: readAt } : {}),
      ...(failed ? { failed: "Não foi possível ler os créditos do RPC." } : {}),
    } satisfies ReadState,
  };
}

export function RpcCreditsBanner({ onOpen }: { onOpen?: () => void }) {
  const { view } = useRpcCredits();
  const alert = view?.alert;
  if (!alert) return null;
  return (
    <div className="notice rpc-credits-banner" role="alert">
      <Warning size={18} weight="fill" aria-hidden="true" />
      <span>
        <strong>{uiText(alert.title)}</strong>
        {(view.projection.source === "estimate" || view.projection.aged) &&
        alert.kind === "low"
          ? uiText(" (estimativa)")
          : ""}
      </span>
      {onOpen && (
        <button type="button" onClick={onOpen}>
          {uiText("Ver créditos")}
        </button>
      )}
    </div>
  );
}

export function sourceText(view: RpcCreditsView) {
  const { projection } = view;
  const plan = view.helius.plan ? ` (plano ${view.helius.plan})` : "";
  if (projection.source === "helius" && projection.aged)
    return `Números da Helius${plan} da última leitura, feita ${ageText(view.checkedAt - (projection.readAt ?? view.checkedAt))}, menos o uso médio desde então.`;
  if (projection.source === "helius")
    return `Números da Helius${plan}${view.helius.lastAt ? `, lidos às ${new Date(view.helius.lastAt).toLocaleTimeString(uiLocale())}` : ""}.`;
  if (projection.source === "estimate")
    return "Estimativa: chamadas deste bot × preço por método da Helius. Não conta WebSocket nem outros apps na mesma chave.";
  if (view.helius.configured)
    return "Sem o total do plano: informe os créditos mensais (estimativa).";
  return "Sem o total do plano: informe o ID do projeto Helius (números reais) ou os créditos mensais (estimativa).";
}

/** "há 40 min", "há 5 h", "há 3 dias". */
function ageText(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `há ${hours} h` : `há ${Math.floor(hours / 24)} dias`;
}

/** What happened to Helius' numbers when the project ID is saved: not used
 * (another RPC, or the last reading is of an ended cycle), or still used
 * after a failed reading. Says only what the projection really uses. */
export function heliusText(view: RpcCreditsView) {
  const { helius, projection } = view;
  if (!helius.configured) return undefined;
  if (!helius.rpcIsHelius)
    return "O RPC principal não é da Helius: o ID do projeto não é usado.";
  const age =
    helius.lastAt !== undefined
      ? ageText(view.checkedAt - helius.lastAt)
      : undefined;
  if (projection.source === "helius")
    return helius.error && age
      ? `Helius: ${helius.error} Usando a última leitura, feita ${age}${projection.aged ? ", menos o uso desde então" : ""}.`
      : undefined;
  const ended = helius.cycleEnded && age;
  if (!helius.error && !ended) return undefined;
  return [
    "Helius:",
    helius.error,
    ended && `Última leitura ${age}, de um ciclo encerrado: não é usada.`,
    projection.source === "estimate" && "Usando a estimativa.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The last write of the counters failed: the card reads the saved file. */
export const RPC_CREDITS_SAVE_FAILED =
  "Não consegui salvar os créditos do RPC no disco: os números podem estar atrasados.";

export function RpcCreditsPanel() {
  const { view, failed, reload, read } = useRpcCredits(60_000);
  // Two reads missed: the numbers are of then, and say so.
  const stuck = useAgeKind(read, 2 * 60_000) === "stuck";
  const [editing, setEditing] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [monthly, setMonthly] = useState("");
  const [resetDay, setResetDay] = useState("1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const open = () => {
    if (!view) return;
    setProjectId(view.settings.projectId);
    setMonthly(
      view.settings.monthlyCredits ? String(view.settings.monthlyCredits) : "",
    );
    setResetDay(String(view.settings.resetDay));
    setError("");
    setEditing(true);
  };
  async function save() {
    setBusy(true);
    setError("");
    try {
      const credits = monthly.replace(/\D/g, "");
      await api("settings", {
        heliusProjectId: projectId.trim(),
        rpcMonthlyCredits: credits ? Number(credits) : 0,
        rpcCreditResetDay: Math.min(28, Math.max(1, Number(resetDay) || 1)),
      });
      setEditing(false);
      reload();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Não foi possível salvar os créditos do RPC.",
      );
    } finally {
      setBusy(false);
    }
  }
  const projection = view?.projection;
  const heliusNote = view ? heliusText(view) : undefined;
  return (
    <section
      className={`panel engine-panel rpc-credits-panel${view?.alert ? " alerting" : ""}`}
      aria-label={uiText("Créditos do RPC")}
    >
      <div className="engine-panel-head rpc-credits-head">
        <Gauge size={20} className="section-icon" aria-hidden="true" />
        <strong>{uiText("Créditos do RPC")}</strong>
        {view && !editing && (
          <button type="button" className="button" onClick={open}>
            {uiText("Configurar")}
          </button>
        )}
      </div>
      {failed && !view ? (
        <p role="status">
          {uiText("Não foi possível ler os créditos do RPC.")}
        </p>
      ) : view === undefined ? (
        <p>{uiText("Carregando…")}</p>
      ) : view === null ? (
        <p>{uiText("Sem dados de créditos ainda.")}</p>
      ) : (
        <>
          {view.alert && (
            <p className="rpc-credits-alert warn-note" role="alert">
              <Warning size={14} weight="fill" aria-hidden="true" />
              <span>{uiText(view.alert.title)}</span>
            </p>
          )}
          <dl className="rpc-credits-grid" data-aged={stuck ? "" : undefined}>
            <div>
              <dt>{uiText("Uso por dia")}</dt>
              <dd>
                {projection?.perDay !== undefined
                  ? uiText(`~${whole(projection.perDay)}`)
                  : "—"}
              </dd>
            </div>
            <div>
              <dt>{uiText("Hoje (UTC)")}</dt>
              <dd>
                {view.today ? uiText(whole(view.today.credits)) : "0"}
                {view.today
                  ? uiText(` · ${whole(view.today.requests)} chamadas`)
                  : ""}
              </dd>
            </div>
            <div>
              <dt>{uiText("Créditos restantes")}</dt>
              <dd>
                {projection?.remaining !== undefined
                  ? uiText(
                      `${projection.source === "estimate" || projection.aged ? "~" : ""}${whole(projection.remaining)}`,
                    )
                  : "—"}
                {projection?.limit
                  ? uiText(` de ${whole(projection.limit)}`)
                  : ""}
              </dd>
            </div>
            <div>
              <dt>{uiText("Dias restantes")}</dt>
              <dd className={view.alert ? "loss" : undefined}>
                {projection?.daysLeft !== undefined
                  ? uiText(`~${daysText(projection.daysLeft)}`)
                  : "—"}
              </dd>
            </div>
            <div>
              <dt>{uiText("Renova em")}</dt>
              <dd>
                {projection?.resetAt !== undefined &&
                projection.daysToReset !== undefined
                  ? uiText(
                      `${new Date(projection.resetAt).toISOString().slice(0, 10)} (~${daysText(projection.daysToReset)} dias)`,
                    )
                  : "—"}
              </dd>
            </div>
            <div>
              <dt>{uiText("Recusas hoje")}</dt>
              <dd>
                {view.today
                  ? uiText(
                      `${whole(view.today.refusals)}${view.today.exhausted ? ` (${whole(view.today.exhausted)} sem créditos)` : ""}`,
                    )
                  : "0"}
              </dd>
            </div>
          </dl>
          {stuck && (
            <p className="rpc-credits-note">
              <DataAge read={read} staleMs={2 * 60_000} />
            </p>
          )}
          <p className="rpc-credits-note">{uiText(sourceText(view))}</p>
          {heliusNote && (
            <p className="rpc-credits-note" role="status">
              {uiText(heliusNote)}
            </p>
          )}
          {view.saveFailed && (
            <p className="rpc-credits-note" role="status">
              {uiText(RPC_CREDITS_SAVE_FAILED)}
            </p>
          )}
          {view.countingSince && projection?.source !== "helius" && (
            <p className="rpc-credits-note">
              {uiText("Contando desde")}{" "}
              {new Date(view.countingSince).toLocaleString(uiLocale())}.
            </p>
          )}
          {editing && (
            <form
              className="rpc-credits-form"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <label>
                {uiText(
                  "ID do projeto Helius (dashboard da Helius; números reais)",
                )}
                <input
                  value={projectId}
                  onChange={(event) => setProjectId(event.target.value)}
                  placeholder={uiText("xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx")}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
              <label>
                {uiText("Créditos do plano por mês (estimativa sem o ID)")}
                <input
                  value={monthly}
                  onChange={(event) => setMonthly(event.target.value)}
                  placeholder={uiText("ex.: 10000000 (Developer)")}
                  inputMode="numeric"
                />
              </label>
              <label>
                {uiText("Dia da renovação (1–28, UTC)")}
                <input
                  value={resetDay}
                  onChange={(event) => setResetDay(event.target.value)}
                  inputMode="numeric"
                />
              </label>
              {error && (
                <p className="rpc-credits-alert" role="alert">
                  {uiText(error)}
                </p>
              )}
              <div className="rpc-credits-actions">
                <button
                  type="button"
                  className="button"
                  onClick={() => setEditing(false)}
                  disabled={busy}
                >
                  {uiText("Cancelar")}
                </button>
                <button
                  type="submit"
                  className="button primary"
                  disabled={busy}
                >
                  {busy ? uiText("Salvando…") : uiText("Salvar")}
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
