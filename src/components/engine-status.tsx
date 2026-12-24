"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowClockwise,
  Cpu,
  LockKey,
  LockKeyOpen,
  ShieldWarning,
  X,
} from "@phosphor-icons/react";
import type { EngineStatus, ServerVaultStatus } from "@/lib/types";
import { api, TerminalApiError } from "@/lib/terminal-api";
import { Modal } from "./modal";

/** Engine (background process) state as seen by the panel. */
export type EngineView =
  | { state: "checking" }
  | { state: "offline"; message: string; checkedAt: number }
  | { state: "online"; status: EngineStatus; checkedAt: number };

/** While offline the panel asks again sooner, so it comes back by itself as
 * soon as the engine answers (no reload or restart by hand). */
export const OFFLINE_RETRY_MS = 3_000;
/** Above the proxy's 10 s challenge timeout, so its own answer arrives first. */
export const STATUS_TIMEOUT_MS = 12_000;
/** One status request at a time: the poll, focus/visibility/online and the
 * 3 s retry while offline never stack them (one asked for while another is
 * in flight is dropped). A refresh asked for explicitly (after "Bloquear
 * agora") is not dropped: the request in flight may have been answered
 * before what the refresh is for, so it marks one more read, made as soon
 * as that one ends. Any number of refreshes during one request make only
 * that one more read. */
export function singleFlight(read: () => Promise<void>) {
  let busy = false;
  let again = false;
  const poll = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      await read();
    } finally {
      busy = false;
      if (again) {
        again = false;
        void poll();
      }
    }
  };
  const refresh = (): Promise<void> => {
    if (!busy) return poll();
    again = true;
    return Promise.resolve();
  };
  return { poll, refresh };
}
export function useEngineStatus(intervalMs = 10_000) {
  const [view, setView] = useState<EngineView>({ state: "checking" });
  const mounted = useRef(true);
  const offline = useRef(false);
  const read = useCallback(async () => {
    try {
      // A read-only GET: safe to abort, so a hung request cannot hold the
      // guard and stop the retries.
      const status = await api<EngineStatus>(
        "engine",
        undefined,
        AbortSignal.timeout(STATUS_TIMEOUT_MS),
      );
      offline.current = false;
      if (mounted.current)
        setView({ state: "online", status, checkedAt: Date.now() });
    } catch (error) {
      offline.current = true;
      if (!mounted.current) return;
      const timedOut =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      setView({
        state: "offline",
        message:
          error instanceof TerminalApiError && error.code === "engine-offline"
            ? error.message
            : error instanceof Error && !timedOut
              ? error.message
              : "Engine sem resposta.",
        checkedAt: Date.now(),
      });
    }
  }, []);
  // One request at a time: the 3 s retry plus focus/visibility/online must
  // not stack requests while the engine accepts but does not answer. A
  // reload asked for during one reads again once it ends (singleFlight).
  const [flight] = useState(() => singleFlight(read));
  const load = flight.poll;
  useEffect(() => {
    mounted.current = true;
    void load();
    // Ticks every OFFLINE_RETRY_MS; while online only every intervalMs loads.
    // Elapsed time on the monotonic clock: a wall-clock jump (PC resuming
    // from sleep) must not stall or burst the polling.
    let last = performance.now();
    const timer = setInterval(
      () => {
        if (document.visibilityState !== "visible") return;
        const elapsed = performance.now() - last;
        if (!offline.current && elapsed < intervalMs - 50) return;
        last = performance.now();
        void load();
      },
      Math.min(OFFLINE_RETRY_MS, intervalMs),
    );
    // Back to the tab, window focus or network back (PC resumed): ask now.
    const now = () => {
      if (document.visibilityState !== "visible") return;
      last = performance.now();
      void load();
    };
    document.addEventListener("visibilitychange", now);
    window.addEventListener("focus", now);
    window.addEventListener("online", now);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", now);
      window.removeEventListener("focus", now);
      window.removeEventListener("online", now);
    };
  }, [load, intervalMs]);
  return { view, reload: flight.refresh };
}

export function ageText(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return "—";
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
export function beatAgeMs(
  status: Pick<EngineStatus, "heartbeat">,
  checkedAt: number,
  now = Date.now(),
) {
  const { lastBeatAt, ageMs } = status.heartbeat;
  if (typeof ageMs === "number" && Number.isFinite(ageMs))
    return ageMs + Math.max(0, now - checkedAt);
  if (!lastBeatAt) return null;
  return Math.max(0, now - Date.parse(lastBeatAt));
}
export function beatAgeText(ms: number | null) {
  return ms === null ? "—" : ageText(new Date(0).toISOString(), ms);
}
export function uptimeText(seconds: number) {
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
/** Status tone: info (working), warn (needs you), neutral (in between).
 * Green/red stay reserved for gain/loss and range. */
/** The engine's state for the chip and Serviços. `short`: one word for a
 * narrow header (the chip never shows a bare dot). */
export function engineSummary(view: EngineView) {
  if (view.state === "checking")
    return {
      tone: "neutral",
      label: "Engine",
      detail: "Consultando…",
      short: "Consultando…",
    };
  if (view.state === "offline")
    return {
      tone: "warn",
      label: "Engine offline",
      detail: "Offline",
      short: "Offline",
    };
  const { vault, heartbeat } = view.status;
  const age = beatAgeMs(view.status, view.checkedAt);
  const stale = age === null || age > 3 * heartbeat.intervalMs;
  if (stale || !heartbeat.held)
    return {
      tone: "warn",
      label: "Engine",
      detail: "Sem sinal",
      short: "Sem sinal",
    };
  if (vault.state === "opening")
    return {
      tone: "neutral",
      label: "Engine",
      detail: "Abrindo cofre…",
      short: "Abrindo cofre…",
    };
  if (vault.state === "locked")
    return view.status.autoUnlock.lockedByUser
      ? {
          tone: "warn",
          label: "Engine",
          detail: "Bloqueado manualmente",
          short: "Bloqueado",
        }
      : {
          tone: "warn",
          label: "Engine",
          detail: "Cofre travado",
          short: "Cofre travado",
        };
  return {
    tone: "info",
    label: "Engine",
    detail: vault.source === "auto" ? "Aberto automaticamente" : "Cofre aberto",
    short: "Ativo",
  };
}

export function EngineChip({
  view,
  network,
  onOpen,
}: {
  view: EngineView;
  /** "Solana Mainnet · RPC próprio": said in the tooltip, not in the bar. */
  network?: string;
  onOpen: () => void;
}) {
  const summary = engineSummary(view);
  const state =
    view.state === "online"
      ? `Engine online · PID ${view.status.pid} · último sinal há ${beatAgeText(beatAgeMs(view.status, view.checkedAt))} · ${summary.detail}`
      : view.state === "offline"
        ? view.message
        : "Consultando o engine…";
  const title = network ? `${state} · ${network}` : state;
  // All well: one word. How the vault opened is in the tooltip and in
  // Serviços; any state that needs a look keeps its words.
  const well = summary.tone === "info";
  return (
    <button
      type="button"
      className={`engine-chip tone-${summary.tone}`}
      title={uiText(title)}
      aria-label={uiText(
        well
          ? `Engine ativo: ${summary.detail}. Abrir Serviços.`
          : `${summary.label}: ${summary.detail}. Abrir Serviços.`,
      )}
      onClick={onOpen}
    >
      <span className="status-dot" aria-hidden="true" />
      {!well && (
        <span className="engine-chip-label">
          {view.state === "offline" ? uiText("Offline") : uiText("Engine")}
        </span>
      )}
      {!well && view.state !== "offline" && (
        <span className="engine-chip-detail">{uiText(summary.detail)}</span>
      )}
      <span className="engine-chip-short">{uiText(summary.short)}</span>
    </button>
  );
}

export function EnginePanel({
  view,
  setup,
  onReload,
  onUnlock,
  canControl,
}: {
  view: EngineView;
  /** How this install is set up; absent until it is read. */
  setup?: {
    network: string;
    rpcConfigured: boolean;
    jupiterConfigured: boolean;
    storage: string;
  };
  onReload: () => void;
  onUnlock: () => void;
  canControl: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const summary = engineSummary(view);
  const services =
    view.state === "online" ? Object.entries(view.status.services) : [];
  const troubled = services.filter(([, service]) => serviceTroubled(service));
  async function restart() {
    setBusy(true);
    setMessage("");
    try {
      await api("engine/restart", {});
      setMessage(
        "Reiniciando: a tarefa do Windows inicia um novo engine em alguns segundos.",
      );
      setTimeout(onReload, 4000);
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Não foi possível reiniciar.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel engine-panel" aria-label={uiText("Engine")}>
      <div className="engine-panel-head">
        <Cpu size={20} className="section-icon" aria-hidden="true" />
        <strong>{uiText(engineHeadline(view))}</strong>
        {view.state === "online" && (
          <span className={`badge ${summary.tone}`}>
            {uiText(summary.detail)}
          </span>
        )}
      </div>
      {view.state === "offline" && (
        <div className="engine-offline">
          <p>{uiText("Sem engine, nenhuma automação roda.")}</p>
          <ol>
            <li>
              {uiText("Terminal:")} <code>{"npm run engine"}</code>
            </li>
            <li>
              {uiText("Ou, uma vez:")} <code>{"npm run engine:install"}</code>{" "}
              {uiText("(inicia com o Windows).")}
            </li>
            <li>
              {uiText("Logs:")} <code>{"data/logs/engine.log"}</code>
            </li>
          </ol>
        </div>
      )}
      {view.state === "online" && (
        <>
          <dl className="engine-facts">
            <div>
              <dt>{uiText("Ativo há")}</dt>
              <dd>{uiText(uptimeText(view.status.uptimeSeconds))}</dd>
            </div>
            <div>
              <dt>{uiText("Último sinal")}</dt>
              <dd>
                {uiText(
                  "há " + beatAgeText(beatAgeMs(view.status, view.checkedAt)),
                )}
              </dd>
            </div>
            {setup && (
              <>
                <div>
                  <dt>{uiText("Rede")}</dt>
                  <dd>
                    {uiText(
                      setup.network === "devnet" ? "Devnet" : "Solana Mainnet",
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{uiText("RPC")}</dt>
                  <dd
                    className={setup.rpcConfigured ? undefined : "amber-text"}
                  >
                    {uiText(setup.rpcConfigured ? "Próprio" : "Público padrão")}
                  </dd>
                </div>
                <div>
                  <dt>{uiText("Jupiter")}</dt>
                  <dd
                    className={
                      setup.jupiterConfigured ? undefined : "amber-text"
                    }
                  >
                    {uiText(
                      setup.jupiterConfigured
                        ? "Chave configurada"
                        : "Sem chave",
                    )}
                  </dd>
                </div>
              </>
            )}
          </dl>
          {view.status.vault.state === "locked" && (
            <div className="engine-locked" role="status">
              <LockKey size={18} aria-hidden="true" />
              <span>
                {view.status.autoUnlock.lockedByUser
                  ? uiText("Bloqueado manualmente — abra com a senha.")
                  : uiText(
                      "Cofre travado — abra com a senha para as automações assinarem.",
                    )}
                {view.status.autoUnlock.lastAttempt &&
                  !view.status.autoUnlock.lastAttempt.ok &&
                  uiText(
                    ` Abertura automática: ${view.status.autoUnlock.lastAttempt.message}`,
                  )}
              </span>
              <button className="button small" onClick={onUnlock}>
                <LockKeyOpen size={16} aria-hidden="true" />{" "}
                {uiText("Abrir cofre")}
              </button>
            </div>
          )}
          {troubled.length > 0 && (
            <ul
              className="engine-services"
              aria-label={uiText("Serviços com problema")}
            >
              {troubled.map(([name, service]) => (
                <EngineServiceRow key={name} name={name} service={service} />
              ))}
            </ul>
          )}
          <details className="review-details">
            <summary>{uiText("Detalhes")}</summary>
            <dl className="engine-facts">
              <div>
                <dt>{uiText("PID")}</dt>
                <dd className="mono">{uiText(view.status.pid)}</dd>
              </div>
              <div>
                <dt>{uiText("Versão")}</dt>
                <dd className="mono">{view.status.version}</dd>
              </div>
              <div>
                <dt>{uiText("Iniciado por")}</dt>
                <dd>
                  {view.status.launchedBy === "task"
                    ? view.status.platform === "win32"
                      ? uiText("Tarefa do Windows")
                      : uiText("Inicialização automática")
                    : view.status.launchedBy === "embedded"
                      ? uiText("Modo embutido (dev)")
                      : uiText("Terminal (manual)")}
                </dd>
              </div>
              <div>
                <dt>{uiText("Cofre")}</dt>
                <dd>
                  {view.status.vault.state === "unlocked"
                    ? view.status.vault.source === "auto"
                      ? uiText("Aberto automaticamente")
                      : uiText("Aberto (sem prazo)")
                    : view.status.vault.state === "opening"
                      ? uiText("Abrindo…")
                      : uiText("Travado")}
                </dd>
              </div>
              {setup && (
                <div>
                  <dt>{uiText("Dados guardados em")}</dt>
                  <dd>{uiText(setup.storage)}</dd>
                </div>
              )}
            </dl>
            <ul
              className="engine-services"
              aria-label={uiText("Serviços do supervisor")}
            >
              {services.map(([name, service]) => (
                <EngineServiceRow key={name} name={name} service={service} />
              ))}
            </ul>
          </details>
          {view.status.lastErrors.length > 0 && (
            <details className="review-details">
              <summary>
                {uiText("Últimos erros (")}
                {uiText(view.status.lastErrors.length)})
              </summary>
              <ul className="engine-errors">
                {view.status.lastErrors.map((item) => (
                  <li key={`${item.at}-${item.service}`}>
                    <time>{new Date(item.at).toLocaleString(uiLocale())}</time>{" "}
                    <strong>{uiText(item.service)}</strong>:{" "}
                    {uiText(item.message)}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <div className="service-actions">
            {view.status.canRestart ? (
              <button
                className="button small"
                disabled={busy || !canControl}
                title={
                  canControl
                    ? uiText(
                        "Encerra o engine; a tarefa do Windows inicia outro",
                      )
                    : uiText("Abra o cofre neste navegador para reiniciar")
                }
                onClick={() => void restart()}
              >
                <ArrowClockwise size={16} aria-hidden="true" />{" "}
                {uiText("Reiniciar engine")}
              </button>
            ) : (
              <span className="muted engine-restart-hint">
                {uiText("Manual: Ctrl+C e")} <code>{"npm run engine"}</code>.
              </span>
            )}
          </div>
          {message && (
            <p className="muted" role="status">
              {uiText(message)}
            </p>
          )}
        </>
      )}
    </section>
  );
}
const serviceNames: Record<string, string> = {
  automations: "Automações (faixa e TP/SL)",
  signedBatches: "Lotes assinados",
  reconciliation: "Reconciliação e histórico",
};
type EngineService = EngineStatus["services"][string];
/** A service that says it runs but began no cycle for 3 minutes: stuck in
 * one, or its loop stopped (the old "Verificar executor"). Its loops run
 * every 1 to 10 s, and a slow cycle stays well under it. */
export const SERVICE_STALE_MS = 3 * 60_000;
export const serviceStale = (service: EngineService, now = Date.now()) =>
  service.running &&
  !service.error &&
  !!service.heartbeatAt &&
  now - Date.parse(service.heartbeatAt) > SERVICE_STALE_MS;
/** A supervisor service is in trouble when it stopped, reported an error or
 * went quiet: shown outside Detalhes, so a problem is never folded away. */
export const serviceTroubled = (service: EngineService, now = Date.now()) =>
  !service.running || !!service.error || serviceStale(service, now);
function EngineServiceRow({
  name,
  service,
}: {
  name: string;
  service: EngineService;
}) {
  return (
    <li>
      <span
        className={`status-dot ${serviceTroubled(service) ? "is-warn" : ""}`}
        aria-hidden="true"
      />
      <span>{uiText(serviceNames[name] || name)}</span>
      <small>
        {service.error
          ? uiText(service.error)
          : serviceStale(service)
            ? uiText(`sem novo ciclo há ${ageText(service.heartbeatAt)}`)
            : service.running
              ? uiText(
                  `${service.busy ? "em ciclo · " : ""}há ${ageText(service.heartbeatAt)}`,
                )
              : uiText("parado")}
      </small>
    </li>
  );
}
/** The one line of the engine card of Serviços: working, silent for how
 * long, or stopped. PID, version and the supervisor's services are in its
 * Detalhes. */
export function engineHeadline(view: EngineView, now = Date.now()) {
  if (view.state === "checking") return "Consultando o engine…";
  if (view.state === "offline") return "Engine parado";
  const age = beatAgeMs(view.status, view.checkedAt, now);
  const { heartbeat } = view.status;
  if (age === null || age > 3 * heartbeat.intervalMs || !heartbeat.held)
    return age === null
      ? "Engine sem sinal"
      : `Sem sinal há ${beatAgeText(age)}`;
  return "Engine funcionando";
}

type EmergencyLockResult = {
  engineLocked?: boolean;
  durable?: boolean;
  /** A file of the auto-unlock that could not be deleted (Linux). */
  leftover?: string;
};
/** What "Bloquear agora" shows for the engine's answer: `durable: false`,
 * locked now and open again by itself on the next start. */
export function emergencyLockOutcome(result: EmergencyLockResult): {
  locked: boolean;
  error?: string;
} {
  if (!result.engineLocked)
    return {
      locked: false,
      error:
        "O engine continua com o cofre aberto (sessão deste navegador expirada). Aguarde reconectar e tente de novo, ou encerre o engine.",
    };
  return result.durable === false
    ? {
        locked: true,
        error:
          "Cofre bloqueado agora, mas o bloqueio não sobrevive a um reinício: a abertura automática continua ativa.",
      }
    : result.leftover
      ? {
          locked: true,
          error: `Cofre bloqueado. Não foi possível apagar ${result.leftover}: apague manualmente.`,
        }
      : { locked: true };
}

/** What "Abrir sozinho ao iniciar o engine" means on this system, shown
 * before it is turned on. Linux has no DPAPI: the key that opens the vault
 * sits in a file of the user, and the text says what that does not cover. */
export function autoUnlockRisk(
  keystore: NonNullable<ServerVaultStatus["autoUnlock"]>["keystore"],
) {
  return keystore === "linux-user-keyfile"
    ? "Neste sistema (Linux), a chave que abre o cofre fica gravada em um arquivo no seu disco, que só o seu usuário pode ler. Isso protege contra outros usuários do computador e contra a cópia só da pasta do cofre. Não protege contra programas rodando com o seu usuário, nem contra quem tiver acesso ao disco: no WSL, o disco do Linux é um arquivo que o seu usuário do Windows consegue ler. A senha nunca é gravada. Use uma carteira com saldo limitado."
    : "Qualquer programa do seu usuário do Windows pode abrir o cofre. Use uma carteira com saldo limitado.";
}

/** Serviços → Cofre: the vault stays open ("always open"); only the
 * auto-unlock switch and an emergency lock remain. */
export function VaultControls({
  status,
  canManage,
  onStatus,
  onLocked,
}: {
  status: ServerVaultStatus | null;
  canManage: boolean;
  onStatus: (status: ServerVaultStatus) => void;
  onLocked: () => void;
}) {
  const [password, setPassword] = useState("");
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revoking, setRevoking] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const auto = status?.autoUnlock;
  const enabled = !!auto?.enabled;
  // Asks for the password when it was not typed in the last 10 minutes
  // (api() handles "reauth-required"); this browser stays trusted.
  async function revokeDevices() {
    setBusy(true);
    setError("");
    try {
      onStatus(await api<ServerVaultStatus>("vault/devices/revoke", {}));
      setRevoked(true);
      setRevoking(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível revogar.");
    } finally {
      setBusy(false);
    }
  }
  async function change(next: boolean) {
    setBusy(true);
    setError("");
    try {
      const result = await api<ServerVaultStatus>("vault/auto-unlock", {
        enabled: next,
        ...(next ? { password } : {}),
      });
      onStatus(result);
      setAsking(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível alterar.");
    } finally {
      setPassword("");
      setBusy(false);
    }
  }
  async function lockNow() {
    if (
      !window.confirm(
        uiText(
          "Bloquear o cofre agora? As automações param de assinar até abrir o cofre com a senha, mesmo após reiniciar o engine.",
        ),
      )
    )
      return;
    setBusy(true);
    setError("");
    try {
      const outcome = emergencyLockOutcome(
        await api<EmergencyLockResult>("vault/lock", {}),
      );
      if (outcome.locked) onLocked();
      if (outcome.error) setError(outcome.error);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Não foi possível bloquear. Encerre o engine para tirar a chave da memória.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="panel engine-panel vault-controls"
      aria-label={uiText("Cofre")}
    >
      <div className="engine-panel-head">
        <LockKey size={20} className="section-icon" aria-hidden="true" />
        <strong>{uiText("Cofre")}</strong>
      </div>
      {!auto?.available ? (
        <p className="muted">
          {uiText(
            "Abertura automática indisponível (requer Windows ou Linux): após reiniciar o engine, abra o cofre com a senha.",
          )}
        </p>
      ) : (
        <>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={enabled || asking}
              disabled={busy || !canManage}
              onChange={(event) => {
                if (event.target.checked) setAsking(true);
                else if (enabled) void change(false);
                else setAsking(false);
              }}
            />
            {uiText("Abrir sozinho ao iniciar o engine")}
          </label>
          <p className="auto-unlock-risk" role="note">
            <ShieldWarning size={16} aria-hidden="true" />
            <span>{uiText(autoUnlockRisk(auto.keystore))}</span>
          </p>
          {asking && !enabled && (
            <form
              className="auto-unlock-confirm"
              onSubmit={(event) => {
                event.preventDefault();
                void change(true);
              }}
            >
              <label className="field-label">
                {uiText("Senha do cofre")}
                <input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  minLength={8}
                  maxLength={256}
                  required
                  disabled={busy}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </label>
              <div className="service-actions">
                <button
                  className="button primary small"
                  type="submit"
                  disabled={busy}
                >
                  {busy ? uiText("Protegendo…") : uiText("Ativar")}
                </button>
                <button
                  className="button small"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setAsking(false);
                    setPassword("");
                  }}
                >
                  {uiText("Cancelar")}
                </button>
              </div>
            </form>
          )}
        </>
      )}
      {auto?.off && !enabled && (
        <p className="amber-text">
          {auto.off === "emergency"
            ? uiText(
                "Desligada pelo bloqueio de emergência: a chave deste computador foi apagada. Para ligar de novo, marque a opção acima (pede a senha do cofre).",
              )
            : uiText(
                "Desligada porque a chave do cofre foi trocada. Para ligar de novo, marque a opção acima (pede a senha do cofre).",
              )}
        </p>
      )}
      {auto?.broken && (
        <p className="amber-text">
          {uiText("A abertura automática está ligada mas não vai funcionar:")}{" "}
          {uiText(auto.broken)}{" "}
          {uiText(
            "Ligue de novo: marque a opção acima (pede a senha do cofre).",
          )}
        </p>
      )}
      {auto?.warnings?.map((warning) => (
        <p className="amber-text" key={warning}>
          {uiText(warning)}
        </p>
      ))}
      {auto?.invalid && (
        <p className="amber-text">
          {uiText(
            "Arquivo salvo não corresponde ao cofre atual. Ative novamente.",
          )}
        </p>
      )}
      {auto?.lockedByUser && (
        <p className="amber-text">
          {uiText("Bloqueado manualmente — abra com a senha.")}
        </p>
      )}
      {auto?.lastError && (
        <p className="amber-text">{uiText(auto.lastError)}</p>
      )}
      {canManage && (
        <div className="service-actions">
          <button
            className="button small"
            disabled={busy}
            title={uiText(
              "Tira a chave da memória do engine; as automações param de assinar",
            )}
            onClick={() => void lockNow()}
          >
            <LockKey size={16} aria-hidden="true" />{" "}
            {uiText("Bloquear agora (emergência)")}
          </button>
          {revoking ? (
            <>
              <button
                className="button small"
                disabled={busy}
                onClick={() => void revokeDevices()}
              >
                <ShieldWarning size={16} aria-hidden="true" />{" "}
                {uiText("Confirmar: outros navegadores pedirão a senha")}
              </button>
              <button
                className="button small"
                disabled={busy}
                onClick={() => setRevoking(false)}
              >
                {uiText("Cancelar")}
              </button>
            </>
          ) : (
            <button
              className="button small"
              disabled={busy}
              title={uiText(
                "Encerra o acesso sem senha de todos os outros navegadores",
              )}
              onClick={() => {
                setRevoked(false);
                setRevoking(true);
              }}
            >
              <ShieldWarning size={16} aria-hidden="true" />{" "}
              {uiText("Revogar navegadores confiáveis")}
            </button>
          )}
        </div>
      )}
      {revoked && (
        <p className="muted" role="status">
          {uiText("Navegadores revogados. Este continua confiável.")}
        </p>
      )}
      {error && (
        <p className="error-banner" role="alert">
          {uiText(error)}
        </p>
      )}
    </section>
  );
}

/** Password re-entry for sensitive actions (connections, protections,
 * vault replacement). Resolves true once the engine confirmed it. */
export function ReauthDialog({
  message,
  onDone,
}: {
  message: string;
  onDone: (ok: boolean, status?: ServerVaultStatus) => void;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function confirm() {
    setBusy(true);
    setError("");
    try {
      const status = await api<ServerVaultStatus>("vault/reauth", {
        password,
      });
      setPassword("");
      onDone(true, status);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Senha não confirmada.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      className="reauth-dialog"
      backdropClassName="reauth-backdrop"
      labelledBy="reauth-title"
      onClose={() => onDone(false)}
      closable={!busy}
    >
      <div className="dialog-heading">
        <div>
          <span className="eyebrow">{uiText("Ação sensível")}</span>
          <h2 id="reauth-title">{uiText("Confirme a senha do cofre")}</h2>
        </div>
        <button
          className="icon-button"
          aria-label={uiText("Cancelar")}
          onClick={() => onDone(false)}
        >
          <X size={20} />
        </button>
      </div>
      <p>{uiText(message)}</p>
      <p className="muted">{uiText("Vale por 10 minutos.")}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void confirm();
        }}
      >
        <label className="field-label">
          {uiText("Senha local")}
          <input
            data-autofocus
            type="password"
            autoComplete="current-password"
            value={password}
            minLength={8}
            maxLength={256}
            required
            disabled={busy}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        {error && (
          <p className="error-banner" role="alert">
            {uiText(error)}
          </p>
        )}
        <button className="button primary full" type="submit" disabled={busy}>
          {busy ? uiText("Confirmando…") : uiText("Confirmar e continuar")}
        </button>
      </form>
    </Modal>
  );
}
