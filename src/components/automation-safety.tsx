"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { formatNumber } from "@/lib/display-format";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  Bell,
  PaperPlaneTilt,
  PauseCircle,
  Play,
  ShieldWarning,
} from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import { SettingsCard, useSettingsSection } from "./settings-group";
import type {
  AutomationAutoTrip,
  AutomationSafetyStatus,
  IntegrationSettings,
} from "@/lib/types";

/* Shared client view of the kill switch: the banner, the Serviços control
 * and Settings render the same state and refresh it after each command. */
type Snapshot = { wallet?: string; status?: AutomationSafetyStatus };
let snapshot: Snapshot = {};
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
function publish(wallet: string, status: AutomationSafetyStatus) {
  snapshot = { wallet, status };
  listeners.forEach((listener) => listener());
}
async function refreshSafety(wallet: string) {
  const status = await api<AutomationSafetyStatus>("automation-safety");
  publish(wallet, status);
  return status;
}
async function safetyCommand(wallet: string, body: Record<string, unknown>) {
  const status = await api<AutomationSafetyStatus>("automation-safety", body);
  publish(wallet, status);
  return status;
}
function useSafety(wallet: string | undefined, pollMs?: number) {
  const current = useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot,
  );
  useEffect(() => {
    if (!wallet) return;
    const load = () =>
      void refreshSafety(wallet).catch(() => {
        /* keep the last known state; Settings shows its own errors */
      });
    load();
    if (!pollMs) return;
    // A hidden tab does not poll; it reads again when visible.
    const timer = setInterval(() => !document.hidden && load(), pollMs);
    const onVisible = () => !document.hidden && load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [wallet, pollMs]);
  return current.wallet === wallet ? current.status : undefined;
}
const when = (value?: string) =>
  value
    ? new Date(value).toLocaleString(uiLocale(), {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
const sourceLabel = {
  manual: "Acionada por você",
  loss: "Disparada automaticamente por perda realizada",
  "tvl-drain": "Disparada automaticamente por queda de TVL",
} as const;
/** Tripped by a protection, not by the owner: the TP/SL stays armed under
 * it (automation-safety's automaticKillSwitch). */
const automaticPause = (kill?: AutomationSafetyStatus["killSwitch"]) =>
  !!kill?.active && (kill.source === "loss" || kill.source === "tvl-drain");

/** Visible state banner while the global pause is active. */
export function AutomationPauseBanner({
  wallet,
  onManage,
  suppressed = false,
}: {
  wallet?: string;
  onManage?: () => void;
  /** Keep polling but render nothing (Serviços shows the full control). */
  suppressed?: boolean;
}) {
  const status = useSafety(wallet, 20_000);
  const kill = status?.killSwitch;
  if (suppressed || !wallet || !kill?.active) return null;
  const origin = [
    kill.source ? sourceLabel[kill.source] : "",
    kill.activatedAt ? `em ${when(kill.activatedAt)}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="notice amber automation-pause-banner" role="status">
      <PauseCircle size={18} aria-hidden="true" />
      <span>
        <strong>{uiText("Automações pausadas.")}</strong>{" "}
        {origin ? uiText(`${origin}. `) : ""}
        {kill.reason && kill.source !== "manual"
          ? uiText(`${kill.reason} `)
          : ""}
        {automaticPause(kill)
          ? uiText(
              "Automações não assinam, exceto o TP/SL (segue armado); manuais liberadas.",
            )
          : uiText("Automações não assinam; manuais liberadas.")}
      </span>
      {onManage && (
        <button type="button" onClick={onManage}>
          {uiText("Gerenciar")}
        </button>
      )}
    </div>
  );
}

/** "Pausar todas as automações" with its persisted state. */
export function AutomationPauseControl({
  wallet,
  canResume,
}: {
  wallet?: string;
  /** Resuming needs the unlocked vault (server-enforced as well). */
  canResume: boolean;
}) {
  const status = useSafety(wallet);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Both pauses that hold the TP/SL ask first, since they leave the
  // positions without their stop loss and take profit: "Pausar todas as
  // automações" (no pause yet) and "Pausar também o TP/SL" (over an
  // automatic pause, which keeps it armed).
  const [confirm, setConfirm] = useState<"" | "all" | "tpsl">("");
  const kill = status?.killSwitch;
  // Each question belongs to the state it was asked in: gone (paused or
  // resumed elsewhere, the automatic pause turned manual), it is dropped,
  // never shown again without a click.
  const tpslAsk = automaticPause(kill);
  const paused = !!kill?.active;
  useEffect(() => {
    if (!tpslAsk) setConfirm((c) => (c === "tpsl" ? "" : c));
  }, [tpslAsk]);
  useEffect(() => {
    if (paused) setConfirm((c) => (c === "all" ? "" : c));
  }, [paused]);
  async function run(command: "pause-all" | "resume-all") {
    if (!wallet || busy) return;
    setBusy(true);
    setError("");
    try {
      await safetyCommand(wallet, { command });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Não foi possível alterar a pausa global.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className={`automation-pause-control panel${kill?.active ? " is-active" : ""}`}
      aria-label={uiText("Pausa global das automações")}
      aria-busy={busy}
    >
      <div className="automation-pause-head">
        <ShieldWarning size={20} aria-hidden="true" />
        <strong>{uiText("Pausa global")}</strong>
        <span className={`badge ${kill?.active ? "warn" : "info"}`}>
          {!status
            ? uiText("Consultando…")
            : kill?.active
              ? uiText("Ativa")
              : uiText("Desligada")}
        </span>
      </div>
      {kill?.active && (
        <p>
          {uiText(
            `${kill.source ? sourceLabel[kill.source] : "Pausa ativa"}${kill.activatedAt ? ` em ${when(kill.activatedAt)}` : ""}.${kill.reason ? ` ${kill.reason}` : ""}`,
          )}
        </p>
      )}
      {automaticPause(kill) && (
        <p className="automation-hint">
          {uiText(
            "O TP/SL segue armado nesta pausa: stop loss e take profit continuam valendo.",
          )}
        </p>
      )}
      {kill?.active && (
        <p className="automation-hint">
          {uiText(
            "Tirar a pausa não retoma o que ela pausou: retome cada regra no card da posição.",
          )}
        </p>
      )}
      {confirm === "all" && !paused ? (
        <div className="rule-remove-confirm" role="group" aria-live="polite">
          <span>{uiText("Pausar todas as automações?")}</span>
          <small>
            {uiText(
              "Inclui o TP/SL: o stop loss e o take profit deixam de proteger as posições até você retomar as automações.",
            )}
          </small>
          <div className="service-actions">
            <button
              type="button"
              className="button small danger"
              disabled={!wallet || busy}
              onClick={() => {
                setConfirm("");
                void run("pause-all");
              }}
            >
              <PauseCircle size={16} aria-hidden="true" />
              {uiText("Pausar tudo")}
            </button>
            <button
              type="button"
              className="button small"
              disabled={busy}
              onClick={() => setConfirm("")}
            >
              {uiText("Cancelar")}
            </button>
          </div>
        </div>
      ) : confirm === "tpsl" && automaticPause(kill) ? (
        <div className="rule-remove-confirm" role="group" aria-live="polite">
          <span>{uiText("Pausar também o TP/SL?")}</span>
          <small>
            {uiText(
              "O stop loss e o take profit deixam de proteger as posições até você retomar as automações.",
            )}
          </small>
          <div className="service-actions">
            <button
              type="button"
              className="button small danger"
              disabled={!wallet || busy}
              onClick={() => {
                setConfirm("");
                void run("pause-all");
              }}
            >
              <PauseCircle size={16} aria-hidden="true" />
              {uiText("Pausar o TP/SL")}
            </button>
            <button
              type="button"
              className="button small"
              disabled={busy}
              onClick={() => setConfirm("")}
            >
              {uiText("Cancelar")}
            </button>
          </div>
        </div>
      ) : (
        <div className="service-actions">
          {kill?.active ? (
            <>
              {automaticPause(kill) && (
                <button
                  type="button"
                  className="button small danger"
                  disabled={!wallet || busy}
                  onClick={() => setConfirm("tpsl")}
                >
                  <PauseCircle size={16} aria-hidden="true" />
                  {busy ? uiText("Pausando…") : uiText("Pausar também o TP/SL")}
                </button>
              )}
              <button
                type="button"
                className="button small action-green"
                disabled={!wallet || busy || !canResume}
                title={
                  canResume
                    ? undefined
                    : uiText("Abra o cofre para tirar a pausa")
                }
                onClick={() => void run("resume-all")}
              >
                <Play size={16} aria-hidden="true" />
                {busy ? uiText("Aguarde…") : uiText("Tirar a pausa global")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="button small danger"
              disabled={!wallet || busy || !status}
              onClick={() => setConfirm("all")}
            >
              <PauseCircle size={16} aria-hidden="true" />
              {busy
                ? uiText("Pausando…")
                : uiText("Pausar todas as automações")}
            </button>
          )}
        </div>
      )}
      {status && !kill?.active && confirm !== "all" && (
        <p className="automation-hint">
          {uiText(
            "Inclui o TP/SL: o stop loss e o take profit param de proteger até você retomar.",
          )}
        </p>
      )}
      {kill?.active && !canResume && !busy && !confirm && (
        <small className="disabled-reason" role="note">
          {uiText("Abra o cofre para tirar a pausa.")}
        </small>
      )}
      {error && (
        <p className="exit-trigger-error" role="alert">
          {uiText(error)}
        </p>
      )}
    </section>
  );
}

type TripDraft = Record<keyof AutomationAutoTrip, string | boolean>;
const tripDraft = (trip: AutomationAutoTrip): TripDraft => ({
  ...trip,
  lossThreshold: String(trip.lossThreshold),
  lossWindowHours: String(trip.lossWindowHours),
  tvlDrainPercent: String(trip.tvlDrainPercent),
  tvlWindowHours: String(trip.tvlWindowHours),
});
const num = (value: string | boolean) =>
  Number(String(value).replace(",", "."));
const tripNumbers = (draft: TripDraft) => ({
  lossEnabled: !!draft.lossEnabled,
  lossThreshold: num(draft.lossThreshold),
  lossUnit: draft.lossUnit === "usd" ? ("usd" as const) : ("sol" as const),
  lossWindowHours: num(draft.lossWindowHours),
  tvlDrainEnabled: !!draft.tvlDrainEnabled,
  tvlDrainPercent: num(draft.tvlDrainPercent),
  tvlWindowHours: num(draft.tvlWindowHours),
});
type TripField =
  | "lossThreshold"
  | "lossWindowHours"
  | "tvlDrainPercent"
  | "tvlWindowHours";
/** What is wrong with each number, shown under its own field while typing
 * (the order is the save's: its first error is the one it throws). */
export function autoTripFieldErrors(
  draft: TripDraft,
): Partial<Record<TripField, string>> {
  const trip = tripNumbers(draft);
  const errors: Partial<Record<TripField, string>> = {};
  if (!(trip.lossThreshold > 0))
    errors.lossThreshold =
      "Informe a perda máxima como um número maior que zero.";
  if (
    !Number.isInteger(trip.lossWindowHours) ||
    trip.lossWindowHours < 1 ||
    trip.lossWindowHours > 168
  )
    errors.lossWindowHours =
      "A janela de perda deve ter de 1 a 168 horas inteiras.";
  if (!(trip.tvlDrainPercent >= 5 && trip.tvlDrainPercent <= 99))
    errors.tvlDrainPercent = "A queda de TVL deve ficar entre 5% e 99%.";
  if (
    !Number.isInteger(trip.tvlWindowHours) ||
    trip.tvlWindowHours < 1 ||
    trip.tvlWindowHours > 72
  )
    errors.tvlWindowHours =
      "A janela de TVL deve ter de 1 a 72 horas inteiras.";
  return errors;
}
/** Client validation mirroring the server schema, with clear messages. */
export function autoTripFromDraft(draft: TripDraft): AutomationAutoTrip {
  const first = Object.values(autoTripFieldErrors(draft))[0];
  if (first) throw new Error(first);
  return tripNumbers(draft);
}
/** A field's error under it, tied to it by `aria-describedby`. */
function FieldError({ id, text }: { id: string; text?: string }) {
  return text ? (
    <small className="field-error" id={id} role="alert">
      {uiText(text)}
    </small>
  ) : null;
}

/** Settings: the notification channels. Credentials stay on the server: the
 * fields start empty and only what was typed or marked is sent. */
export function NotificationSettings({
  canEdit,
  settings,
  onSettings,
}: {
  canEdit: boolean;
  settings: IntegrationSettings | null;
  onSettings: (status: IntegrationSettings) => void;
}) {
  const [telegramToken, setTelegramToken] = useState("");
  const [telegramChat, setTelegramChat] = useState("");
  const [ownerPhone, setOwnerPhone] = useState("");
  const [commandsEnabled, setCommandsEnabled] = useState<boolean | undefined>();
  const [unpairing, setUnpairing] = useState(false);
  const [discordUrl, setDiscordUrl] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [remove, setRemove] = useState({
    telegram: false,
    discord: false,
    webhook: false,
  });
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const configured = {
    telegram: !!settings?.telegramConfigured,
    discord: !!settings?.discordConfigured,
    webhook: !!settings?.webhookConfigured,
  };
  const anyConfigured =
    configured.telegram || configured.discord || configured.webhook;
  const commands = settings?.telegramCommands;
  const commandsChecked = commandsEnabled ?? !!commands?.enabled;
  async function unpair() {
    setUnpairing(true);
    setError("");
    setMessage("");
    try {
      onSettings(
        await api<IntegrationSettings>("telegram", { command: "unpair" }),
      );
      setMessage("Telegram despareado.");
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Não foi possível desparear.",
      );
    } finally {
      setUnpairing(false);
    }
  }
  const patch: Record<string, string | boolean> = {
    ...(remove.telegram
      ? { telegramBotToken: "", telegramChatId: "" }
      : {
          ...(telegramToken.trim()
            ? { telegramBotToken: telegramToken.trim() }
            : {}),
          ...(telegramChat.trim()
            ? { telegramChatId: telegramChat.trim() }
            : {}),
        }),
    ...(ownerPhone.trim() ? { telegramOwnerPhone: ownerPhone.trim() } : {}),
    ...(commandsEnabled !== undefined && commandsEnabled !== !!commands?.enabled
      ? { telegramCommandsEnabled: commandsEnabled }
      : {}),
    ...(remove.discord
      ? { discordWebhookUrl: "" }
      : discordUrl.trim()
        ? { discordWebhookUrl: discordUrl.trim() }
        : {}),
    ...(remove.webhook
      ? { webhookUrl: "", webhookSecret: "" }
      : {
          ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}),
          ...(webhookSecret.trim()
            ? { webhookSecret: webhookSecret.trim() }
            : {}),
        }),
  };
  async function saveChannels() {
    setSaving(true);
    setError("");
    setMessage("");
    try {
      onSettings(await api<IntegrationSettings>("settings", patch));
      setTelegramToken("");
      setTelegramChat("");
      setOwnerPhone("");
      setCommandsEnabled(undefined);
      setDiscordUrl("");
      setWebhookUrl("");
      setWebhookSecret("");
      setRemove({ telegram: false, discord: false, webhook: false });
      setMessage("Canais salvos no servidor.");
    } catch (cause) {
      const text =
        cause instanceof Error
          ? cause.message
          : "Não foi possível salvar as notificações.";
      setError(text);
      throw new Error(text);
    } finally {
      setSaving(false);
    }
  }
  // "Enviar teste" sends through what is saved: never while an edit waits.
  const unsaved = Object.keys(patch).length > 0;
  useSettingsSection({
    label: "Notificações",
    dirty: () => Object.keys(patch).length > 0,
    save: saveChannels,
  });
  async function test() {
    setTesting(true);
    setError("");
    setMessage("");
    try {
      const { results } = await api<{ results: Record<string, string> }>(
        "automation-safety",
        { command: "test-notification" },
      );
      const names: Record<string, string> = {
        telegram: "Telegram",
        discord: "Discord",
        webhook: "Webhook",
      };
      setMessage(
        Object.entries(results)
          .map(
            ([channel, result]) =>
              `${names[channel] || channel}: ${result === "ok" ? "enviado" : `falhou (${result})`}`,
          )
          .join(" · "),
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Falha ao enviar o teste.",
      );
    } finally {
      setTesting(false);
    }
  }
  const yesNo = (value: boolean) => (value ? "configurado" : "não configurado");
  const locked = !canEdit || saving;
  return (
    <>
      <SettingsCard
        title={uiText("Notificações")}
        status={
          settings
            ? anyConfigured
              ? "Ativas"
              : "Desligadas"
            : // Not read: no seal, never "Desligadas".
              undefined
        }
        wide
        className="automation-settings"
      >
        <form
          className="connection-settings"
          onSubmit={(event) => event.preventDefault()}
        >
          <h3 className="heading-with-icon">
            <Bell size={16} aria-hidden="true" />{" "}
            {uiText("Alertas das automações")}
          </h3>
          <fieldset className="automation-channel" disabled={locked}>
            <legend>
              {uiText("Telegram ·")} {uiText(yesNo(configured.telegram))}
            </legend>
            <label className="field-label">
              {uiText("Token do bot")}
              <input
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                placeholder={
                  configured.telegram
                    ? uiText("Salvo · cole para substituir")
                    : uiText("123456:ABC…")
                }
                value={telegramToken}
                disabled={remove.telegram}
                onChange={(e) => setTelegramToken(e.target.value)}
              />
            </label>
            <label className="field-label">
              {uiText("Chat ID")}
              <input
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  configured.telegram
                    ? uiText("Salvo · informe para substituir")
                    : uiText("-1001234567890 ou @canal")
                }
                value={telegramChat}
                disabled={remove.telegram}
                onChange={(e) => setTelegramChat(e.target.value)}
              />
            </label>
            {configured.telegram && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={remove.telegram}
                  onChange={(e) =>
                    setRemove({ ...remove, telegram: e.target.checked })
                  }
                />
                {uiText("Remover Telegram")}
              </label>
            )}
          </fieldset>
          <fieldset className="automation-channel" disabled={locked}>
            <legend>
              {uiText("Comandos pelo Telegram ·")}{" "}
              {commands?.enabled ? uiText("ativos") : uiText("desligados")}
            </legend>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={commandsChecked}
                onChange={(e) => setCommandsEnabled(e.target.checked)}
              />
              {uiText("Aceitar comandos do meu número")}
            </label>
            <label className="field-label">
              {uiText("Seu telefone (com DDI)")}
              <input
                type="tel"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  commands?.phoneHint
                    ? uiText(
                        `Salvo ${commands.phoneHint} · informe para substituir`,
                      )
                    : "+55 11 91234-5678"
                }
                value={ownerPhone}
                onChange={(e) => setOwnerPhone(e.target.value)}
              />
            </label>
            {commands?.enabled && (
              <p className="muted" role="status">
                {commands.paired
                  ? uiText(
                      `Pareado${commands.pairedUsername ? ` com @${commands.pairedUsername}` : ""}${commands.pairedAt ? ` · desde ${when(commands.pairedAt)}` : ""}`,
                    )
                  : uiText("Aguardando /start no bot")}
              </p>
            )}
            {commands?.paired && (
              <button
                type="button"
                className="button small"
                disabled={!canEdit || unpairing}
                onClick={() => void unpair()}
              >
                {unpairing ? uiText("Despareando…") : uiText("Desparear")}
              </button>
            )}
          </fieldset>
          <fieldset className="automation-channel" disabled={locked}>
            <legend>
              {uiText("Discord ·")} {uiText(yesNo(configured.discord))}
            </legend>
            <label className="field-label">
              {uiText("URL do webhook")}
              <input
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                placeholder={
                  configured.discord
                    ? uiText("Salva · cole para substituir")
                    : uiText("https://discord.com/api/webhooks/…")
                }
                value={discordUrl}
                disabled={remove.discord}
                onChange={(e) => setDiscordUrl(e.target.value)}
              />
            </label>
            {configured.discord && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={remove.discord}
                  onChange={(e) =>
                    setRemove({ ...remove, discord: e.target.checked })
                  }
                />
                {uiText("Remover Discord")}
              </label>
            )}
          </fieldset>
          <fieldset className="automation-channel" disabled={locked}>
            <legend>
              {uiText("Webhook ·")} {uiText(yesNo(configured.webhook))}
            </legend>
            <label className="field-label">
              {uiText("URL")}
              <input
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                placeholder={
                  configured.webhook
                    ? uiText("Salva · cole para substituir")
                    : uiText("https://seu-servico.com/binpilot")
                }
                value={webhookUrl}
                disabled={remove.webhook}
                onChange={(e) => setWebhookUrl(e.target.value)}
              />
            </label>
            <label className="field-label">
              {uiText("Segredo HMAC (opcional)")}
              <input
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                placeholder={
                  settings?.webhookSecretConfigured
                    ? uiText("Salvo · cole para substituir")
                    : uiText("16 a 256 caracteres")
                }
                value={webhookSecret}
                disabled={remove.webhook}
                onChange={(e) => setWebhookSecret(e.target.value)}
              />
              <small>
                {uiText(
                  "Com segredo, cada envio leva X-BinPilot-Signature: sha256=HMAC de “timestamp.corpo” e o cabeçalho X-BinPilot-Timestamp.",
                )}
              </small>
            </label>
            {configured.webhook && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={remove.webhook}
                  onChange={(e) =>
                    setRemove({ ...remove, webhook: e.target.checked })
                  }
                />
                {uiText("Remover webhook")}
              </label>
            )}
          </fieldset>
          {!canEdit && <p className="muted">{uiText("Cofre bloqueado.")}</p>}
          {error && (
            <div className="error-banner" role="alert">
              {uiText(error)}
            </div>
          )}
          {message && (
            <p className="muted" role="status">
              {uiText(message)}
            </p>
          )}
          <div className="automation-actions">
            <button
              type="button"
              className="button small"
              disabled={!canEdit || testing || !anyConfigured || unsaved}
              title={
                unsaved
                  ? uiText("Salve antes: o teste usa o que está salvo")
                  : undefined
              }
              onClick={() => void test()}
            >
              <PaperPlaneTilt size={16} aria-hidden="true" />
              {testing ? uiText("Enviando…") : uiText("Enviar teste")}
            </button>
          </div>
          {unsaved && (
            <small className="muted">
              {uiText(
                "O teste usa o que está salvo: salve as notificações antes de testar.",
              )}
            </small>
          )}
        </form>
      </SettingsCard>
    </>
  );
}

/** Settings: the kill switch's state (its control is in Serviços, one
 * place: "Gerenciar" goes there) and the opt-in auto-trip rules. */
export function AutomationProtectionSettings({
  wallet,
  canEdit,
  onManagePause,
}: {
  wallet?: string;
  canEdit: boolean;
  onManagePause: () => void;
}) {
  const status = useSafety(wallet);
  const [trip, setTrip] = useState<TripDraft | undefined>();
  const [savedTrip, setSavedTrip] = useState<TripDraft | undefined>();
  const [tripError, setTripError] = useState("");
  const [tripSaved, setTripSaved] = useState("");
  useEffect(() => {
    if (status && !trip) {
      setTrip(tripDraft(status.autoTrip));
      setSavedTrip(tripDraft(status.autoTrip));
    }
  }, [status, trip]);
  async function saveTrip() {
    if (!wallet || !trip) return;
    setTripError("");
    setTripSaved("");
    try {
      const autoTrip = autoTripFromDraft(trip);
      await safetyCommand(wallet, { command: "save-auto-trip", autoTrip });
      setTrip(tripDraft(autoTrip));
      setSavedTrip(tripDraft(autoTrip));
      setTripSaved("Proteções automáticas salvas.");
    } catch (cause) {
      const text =
        cause instanceof Error
          ? cause.message
          : "Não foi possível salvar as proteções.";
      setTripError(text);
      throw new Error(text);
    }
  }
  // Only after an edit: the saved values never show an error.
  const tripDirty =
    !!trip && JSON.stringify(trip) !== JSON.stringify(savedTrip);
  const fieldErrors = trip && tripDirty ? autoTripFieldErrors(trip) : {};
  useSettingsSection({
    label: "Proteções automáticas",
    dirty: () => !!trip && JSON.stringify(trip) !== JSON.stringify(savedTrip),
    save: saveTrip,
  });
  return (
    <>
      <SettingsCard
        title={uiText("Pausa global e proteções")}
        status={
          !status && wallet
            ? undefined
            : status?.killSwitch.active
              ? "Pausa ativa"
              : "Opcional"
        }
        className="automation-settings"
      >
        <div className="connection-settings">
          {/* Kept current by the page's banner (page-head.tsx), which
              reads the shared state every 20 s on every page. */}
          <div className="automation-pause-state" role="status">
            <ShieldWarning size={18} aria-hidden="true" />
            <span>
              {uiText("Pausa global:")}{" "}
              <strong>
                {!wallet
                  ? uiText("sem carteira")
                  : !status
                    ? uiText("consultando…")
                    : status.killSwitch.active
                      ? uiText("ativa")
                      : uiText("desligada")}
              </strong>
            </span>
            <button
              type="button"
              className="button small"
              onClick={onManagePause}
            >
              {uiText("Gerenciar")}
            </button>
          </div>
          <h3>{uiText("Disparo automático da pausa")}</h3>
          {trip && (
            <fieldset className="automation-trip" disabled={!canEdit}>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={!!trip.lossEnabled}
                  onChange={(e) =>
                    setTrip({ ...trip, lossEnabled: e.target.checked })
                  }
                />
                {uiText("Perda realizada acumulada")}
              </label>
              <div className="automation-trip-grid">
                <label className="field-label">
                  {uiText("Perda máxima")}
                  <input
                    type="text"
                    inputMode="decimal"
                    value={String(trip.lossThreshold)}
                    disabled={!trip.lossEnabled}
                    onChange={(e) =>
                      setTrip({ ...trip, lossThreshold: e.target.value })
                    }
                    aria-invalid={!!fieldErrors.lossThreshold || undefined}
                    aria-describedby={
                      fieldErrors.lossThreshold
                        ? `trip-lossThreshold-error`
                        : undefined
                    }
                  />
                  <FieldError
                    id="trip-lossThreshold-error"
                    text={fieldErrors.lossThreshold}
                  />
                </label>
                <label className="field-label">
                  {uiText("Unidade")}
                  <select
                    value={String(trip.lossUnit)}
                    disabled={!trip.lossEnabled}
                    onChange={(e) =>
                      setTrip({ ...trip, lossUnit: e.target.value })
                    }
                  >
                    <option value="sol">{uiText("SOL")}</option>
                    <option value="usd">{uiText("USD")}</option>
                  </select>
                </label>
                <label className="field-label">
                  {uiText("Janela (horas)")}
                  <input
                    type="number"
                    min={1}
                    max={168}
                    value={String(trip.lossWindowHours)}
                    disabled={!trip.lossEnabled}
                    onChange={(e) =>
                      setTrip({ ...trip, lossWindowHours: e.target.value })
                    }
                    aria-invalid={!!fieldErrors.lossWindowHours || undefined}
                    aria-describedby={
                      fieldErrors.lossWindowHours
                        ? `trip-lossWindowHours-error`
                        : undefined
                    }
                  />
                  <FieldError
                    id="trip-lossWindowHours-error"
                    text={fieldErrors.lossWindowHours}
                  />
                </label>
              </div>
              {!!status?.realized.count && (
                <small>
                  {uiText(
                    `Agora: ${status.autoTrip.lossUnit === "sol" ? `${formatNumber(status.realized.sol ?? 0, { maximumFractionDigits: 4 })} SOL` : `$${formatNumber(status.realized.usd ?? 0, { maximumFractionDigits: 2 })}`} em ${status.realized.count} ${status.realized.count === 1 ? "encerramento" : "encerramentos"}${status.realized.kept ? " (estimativa: conta token mantido na carteira)" : ""}`,
                  )}
                </small>
              )}
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={!!trip.tvlDrainEnabled}
                  onChange={(e) =>
                    setTrip({ ...trip, tvlDrainEnabled: e.target.checked })
                  }
                />
                {uiText("Queda de TVL da pool")}
              </label>
              <div className="automation-trip-grid">
                <label className="field-label">
                  {uiText("Queda desde o pico (%)")}
                  <input
                    type="text"
                    inputMode="decimal"
                    value={String(trip.tvlDrainPercent)}
                    disabled={!trip.tvlDrainEnabled}
                    onChange={(e) =>
                      setTrip({ ...trip, tvlDrainPercent: e.target.value })
                    }
                    aria-invalid={!!fieldErrors.tvlDrainPercent || undefined}
                    aria-describedby={
                      fieldErrors.tvlDrainPercent
                        ? `trip-tvlDrainPercent-error`
                        : undefined
                    }
                  />
                  <FieldError
                    id="trip-tvlDrainPercent-error"
                    text={fieldErrors.tvlDrainPercent}
                  />
                </label>
                <label className="field-label">
                  {uiText("Janela (horas)")}
                  <input
                    type="number"
                    min={1}
                    max={72}
                    value={String(trip.tvlWindowHours)}
                    disabled={!trip.tvlDrainEnabled}
                    onChange={(e) =>
                      setTrip({ ...trip, tvlWindowHours: e.target.value })
                    }
                    aria-invalid={!!fieldErrors.tvlWindowHours || undefined}
                    aria-describedby={
                      fieldErrors.tvlWindowHours
                        ? `trip-tvlWindowHours-error`
                        : undefined
                    }
                  />
                  <FieldError
                    id="trip-tvlWindowHours-error"
                    text={fieldErrors.tvlWindowHours}
                  />
                </label>
              </div>
              {tripError && (
                <div className="error-banner" role="alert">
                  {uiText(tripError)}
                </div>
              )}
              {tripSaved && (
                <p className="muted" role="status">
                  {uiText(tripSaved)}
                </p>
              )}
            </fieldset>
          )}
          {!canEdit && <p className="muted">{uiText("Cofre bloqueado.")}</p>}
        </div>
      </SettingsCard>
    </>
  );
}
