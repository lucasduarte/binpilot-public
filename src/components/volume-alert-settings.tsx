"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { DecimalTextInput, decimalFieldValue } from "./decimal-field";
import { compactUsd } from "@/lib/display-format";
import { api } from "@/lib/terminal-api";
import { SettingsCard, useSettingsSection } from "./settings-group";
import {
  VOLUME_ALERT_DEFAULTS,
  VOLUME_ALERT_MAX_HOURS,
  volumeAlertInputSchema,
  type VolumeAlertConfig,
} from "@/lib/volume-alert";

/** The form's text, kept as typed. */
export type VolumeAlertDraft = {
  enabled: boolean;
  floor: string;
  hours: string;
};
export const volumeAlertDraft = (
  config: VolumeAlertConfig,
): VolumeAlertDraft => ({
  enabled: config.enabled,
  floor: String(config.floorUsd),
  hours: String(config.hours),
});
const floorOf = (draft: VolumeAlertDraft) => {
  const { value, error } = decimalFieldValue(draft.floor);
  return !error && value !== undefined && value > 0 && value <= 1e12
    ? value
    : undefined;
};
const hoursOf = (draft: VolumeAlertDraft) => {
  const value = Number(draft.hours);
  return Number.isInteger(value) &&
    value >= 1 &&
    value <= VOLUME_ALERT_MAX_HOURS
    ? value
    : undefined;
};
/** What is saved, or the field to fix. */
export function volumeAlertFromDraft(draft: VolumeAlertDraft) {
  const floorUsd = floorOf(draft);
  if (floorUsd === undefined)
    throw new Error("Volume mínimo: valor em USD maior que zero.");
  const hours = hoursOf(draft);
  if (hours === undefined)
    throw new Error(`Horas: de 1 a ${VOLUME_ALERT_MAX_HOURS}.`);
  return volumeAlertInputSchema.parse({
    enabled: draft.enabled,
    floorUsd,
    hours,
  });
}
/** "Alertar quando o volume 24h da pool ficar abaixo de $10K por 2 h". */
export const volumeAlertSentence = (draft: VolumeAlertDraft) => {
  const floor = floorOf(draft);
  const hours = hoursOf(draft);
  return `Alertar quando o volume 24h da pool ficar abaixo de ${floor !== undefined ? compactUsd(floor) : "$X"} por ${hours ?? "N"} h`;
};

/** "Alerta de volume" (Configurações): the wallet's record, the same one
 * the bot's ⚙️ Ajustes edits. Off by default. */
export function VolumeAlertSettings({
  wallet,
  canEdit = true,
  noChannel = false,
}: {
  wallet?: string;
  /** The engine watches the vault's wallet: only its session edits. */
  canEdit?: boolean;
  /** No notification channel configured: nothing would be sent. */
  noChannel?: boolean;
}) {
  const [saved, setSaved] = useState<VolumeAlertConfig>();
  const [draft, setDraft] = useState(() =>
    volumeAlertDraft(VOLUME_ALERT_DEFAULTS),
  );
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!wallet) return;
    let stopped = false;
    api<VolumeAlertConfig>("volume-alert")
      .then((config) => {
        if (stopped) return;
        setSaved(config);
        setDraft(volumeAlertDraft(config));
      })
      .catch((cause) => {
        if (!stopped)
          setError(
            cause instanceof Error ? cause.message : "Alerta indisponível.",
          );
      });
    return () => {
      stopped = true;
    };
  }, [wallet]);
  const locked = !wallet || !canEdit || saving;
  async function save() {
    if (locked) return;
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const config = await api<VolumeAlertConfig>(
        "volume-alert",
        volumeAlertFromDraft(draft),
      );
      setSaved(config);
      setDraft(volumeAlertDraft(config));
      setMessage("Alerta salvo.");
    } catch (cause) {
      const text =
        cause instanceof Error ? cause.message : "Não foi possível salvar.";
      setError(text);
      throw new Error(text);
    } finally {
      setSaving(false);
    }
  }
  useSettingsSection({
    label: "Alerta de volume",
    dirty: () =>
      !locked &&
      JSON.stringify(draft) !==
        JSON.stringify(volumeAlertDraft(saved ?? VOLUME_ALERT_DEFAULTS)),
    save,
  });
  return (
    <SettingsCard
      title={uiText("Alerta de volume")}
      status={
        saved
          ? saved.enabled
            ? "Ligado"
            : "Desligado"
          : !wallet
            ? undefined
            : error
              ? "Não lido"
              : "Lendo…"
      }
    >
      <form
        className="connection-settings"
        onSubmit={(event) => event.preventDefault()}
      >
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={draft.enabled}
            disabled={locked}
            onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
          />
          {uiText(volumeAlertSentence(draft))}
        </label>
        <div className="form-grid">
          <label className="field-label">
            {uiText("Volume 24h mínimo (USD)")}
            <DecimalTextInput
              value={draft.floor}
              min={0}
              placeholder={uiText(String(VOLUME_ALERT_DEFAULTS.floorUsd))}
              disabled={locked}
              onChange={(floor) => setDraft({ ...draft, floor })}
            />
          </label>
          <label className="field-label">
            {uiText("Horas abaixo")}
            <input
              type="number"
              min={1}
              max={VOLUME_ALERT_MAX_HOURS}
              step={1}
              placeholder={uiText(String(VOLUME_ALERT_DEFAULTS.hours))}
              value={draft.hours}
              disabled={locked}
              onChange={(e) => setDraft({ ...draft, hours: e.target.value })}
            />
          </label>
        </div>
        {noChannel && draft.enabled && (
          <p className="muted">
            {uiText("Nenhum canal configurado em Notificações.")}
          </p>
        )}
        {!wallet && (
          <p className="muted">{uiText("Conecte uma carteira para salvar.")}</p>
        )}
        {wallet && !canEdit && (
          <p className="muted">{uiText("Cofre bloqueado.")}</p>
        )}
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
      </form>
    </SettingsCard>
  );
}
