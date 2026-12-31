"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import {
  Bank,
  ChartLineUp,
  Lightning,
  ShieldCheck,
  Warning,
} from "@phosphor-icons/react";
import { HelpLine } from "./help-line";
import { ReadFailedLine } from "./read-failed-line";
import { useLateRead } from "./use-late-read";
import { withoutEmoji } from "@/lib/panel-text";
import { z } from "zod";
import { api } from "@/lib/terminal-api";
import { SettingsCard, useSettingsSection } from "./settings-group";
import {
  BIN_ARRAY_RULE_LINE,
  ENTRY_LIMITS_HELP,
  ENTRY_LIMITS_LABEL,
  FAST_OPEN_HELP,
  FAST_OPEN_LABEL,
  MARKET_PRICE_CHECK_HELP,
  MARKET_PRICE_CHECK_LABEL,
  openingSettingsDraft,
  openingSettingsFromDraft,
  type CheckLine,
  type OpeningSettings,
  type OpeningSettingsDraft,
} from "@/lib/opening-checks";

/** The review lines of an opening (opening-checks.ts): warnings in amber,
 * an unknown market price muted. Never blocks sending. */
export function OpeningCheckNotes({ lines }: { lines: CheckLine[] }) {
  if (!lines.length) return null;
  return (
    <>
      {lines.map((line) =>
        line.muted ? (
          <p key={line.text} className="muted">
            {uiText(line.text)}
          </p>
        ) : (
          <div key={line.text} className="notice amber" role="note">
            <Warning size={20} aria-hidden="true" />
            <span>{uiText(withoutEmoji(line.text))}</span>
          </div>
        ),
      )}
    </>
  );
}

/** Deposit step (open, add, Zap In): the same checks the plan will carry,
 * over the pool as it is now. */
export function OpeningChecks({ address }: { address?: string }) {
  const read = useLateRead<{ lines: CheckLine[] }>(
    address && `pool/${address}/opening-checks`,
  );
  // Silence means "checked, nothing to say": a read that is late or failed
  // is not that.
  if (read.failed)
    return (
      <ReadFailedLine onRetry={read.retry}>
        {uiText("Não deu para conferir o preço da pool contra o mercado.")}
      </ReadFailedLine>
    );
  if (read.slow)
    return (
      <p className="muted" role="status">
        {uiText("Conferindo a pool…")}
      </p>
    );
  return <OpeningCheckNotes lines={read.data?.lines ?? []} />;
}

const errorText = (error: unknown, fallback: string) =>
  error instanceof z.ZodError
    ? error.issues.map((issue) => issue.message).join(" ")
    : error instanceof Error
      ? error.message
      : fallback;

/** Settings: the recent exit window, the optional rent limit and the fast
 * mode, the wallet's own record (the bot's Ajustes → ➕ Abertura edits the
 * same). */
export function OpeningCheckSettings({ wallet }: { wallet?: string }) {
  // The form of the wallet it was read for: another wallet's values are
  // never shown or saved under this one.
  const [loaded, setLoaded] = useState<{
    wallet: string;
    draft: OpeningSettingsDraft;
    saved: OpeningSettingsDraft;
  }>();
  const draft = wallet && loaded?.wallet === wallet ? loaded.draft : undefined;
  const setDraft = (next: OpeningSettingsDraft) =>
    wallet && loaded && setLoaded({ ...loaded, wallet, draft: next });
  const read = (wallet: string, settings: OpeningSettings) => {
    const fresh = openingSettingsDraft(settings);
    setLoaded({ wallet, draft: fresh, saved: fresh });
  };
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!wallet) return;
    const controller = new AbortController();
    api<OpeningSettings>("opening-settings", undefined, controller.signal)
      .then((settings) => read(wallet, settings))
      .catch((cause) => {
        if (!controller.signal.aborted)
          setError(errorText(cause, "Não foi possível ler os avisos."));
      });
    return () => controller.abort();
  }, [wallet]);
  async function save() {
    if (!draft || !wallet) return;
    setSaving(true);
    setError("");
    setMessage("");
    try {
      read(
        wallet,
        await api<OpeningSettings>(
          "opening-settings",
          openingSettingsFromDraft(draft),
        ),
      );
      setMessage("Ajustes da abertura salvos.");
    } catch (cause) {
      const text = errorText(cause, "Não foi possível salvar.");
      setError(text);
      throw new Error(text);
    } finally {
      setSaving(false);
    }
  }
  useSettingsSection({
    label: "Ajustes da abertura",
    dirty: () =>
      !!draft &&
      !!loaded &&
      JSON.stringify(draft) !== JSON.stringify(loaded.saved),
    save,
  });
  return (
    <SettingsCard
      title={uiText("Avisos da abertura, modo rápido e limites de entrada")}
    >
      <form
        className="connection-settings"
        onSubmit={(e) => e.preventDefault()}
      >
        <label className="field-label">
          {uiText("Aviso de saída recente do mesmo token (h)")}
          <input
            type="number"
            min={0}
            max={168}
            step={1}
            value={draft?.hours ?? ""}
            disabled={!draft || saving}
            onChange={(e) =>
              draft && setDraft({ ...draft, hours: e.target.value })
            }
          />
          <small>{uiText("0 desliga.")}</small>
        </label>
        <small className="muted with-icon">
          <Bank size={15} aria-hidden="true" />
          {uiText(withoutEmoji(BIN_ARRAY_RULE_LINE))}
        </small>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={!!draft?.fast}
            disabled={!draft || saving}
            onChange={(e) =>
              draft && setDraft({ ...draft, fast: e.target.checked })
            }
          />
          <Lightning size={15} aria-hidden="true" />
          {uiText(withoutEmoji(FAST_OPEN_LABEL))}
        </label>
        <HelpLine line="Envia no toque, sem a tela de revisão. Abertura ou depósito com aviso ainda mostra a revisão.">
          {uiText(withoutEmoji(FAST_OPEN_HELP))}
        </HelpLine>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={draft ? draft.marketPrice !== false : true}
            disabled={!draft || saving}
            onChange={(e) =>
              draft && setDraft({ ...draft, marketPrice: e.target.checked })
            }
          />
          <ChartLineUp size={15} aria-hidden="true" />
          {uiText(withoutEmoji(MARKET_PRICE_CHECK_LABEL))}
        </label>
        <HelpLine line="Na revisão, compara o preço da pool com a Jupiter e a DexScreener. Nunca segura a abertura.">
          {uiText(withoutEmoji(MARKET_PRICE_CHECK_HELP))}
        </HelpLine>
        <fieldset className="entry-limits">
          <legend>
            <ShieldCheck size={15} aria-hidden="true" />
            {uiText(withoutEmoji(ENTRY_LIMITS_LABEL))}
          </legend>
          <small className="muted">
            {uiText(withoutEmoji(ENTRY_LIMITS_HELP))}
          </small>
          <label className="field-label">
            {uiText("TVL mínimo da pool (USD)")}
            <input
              type="text"
              inputMode="decimal"
              placeholder={uiText("Sem limite")}
              value={draft?.minTvl ?? ""}
              disabled={!draft || saving}
              onChange={(e) =>
                draft && setDraft({ ...draft, minTvl: e.target.value })
              }
            />
          </label>
          <label className="field-label">
            {uiText("Concentração máxima dos maiores holders (%)")}
            <input
              type="text"
              inputMode="decimal"
              placeholder={uiText("Sem limite")}
              value={draft?.maxHolders ?? ""}
              disabled={!draft || saving}
              onChange={(e) =>
                draft && setDraft({ ...draft, maxHolders: e.target.value })
              }
            />
          </label>
          {(
            [
              [
                "flagged",
                "Bloquear pool fora do índice da Meteora, na blacklist ou suspeita",
              ],
              [
                "authorities",
                "Bloquear token com mint, freeze, pausa ou delegado permanente ativo, ou com contas que nascem congeladas",
              ],
              [
                "unknown",
                "Bloquear também quando faltar dado para conferir um limite",
              ],
            ] as const
          ).map(([field, label]) => (
            <label key={field} className="checkbox-label">
              <input
                type="checkbox"
                checked={!!draft?.[field]}
                disabled={!draft || saving}
                onChange={(e) =>
                  draft && setDraft({ ...draft, [field]: e.target.checked })
                }
              />
              {uiText(label)}
            </label>
          ))}
        </fieldset>
        {!wallet && (
          <p className="muted">{uiText("Conecte uma carteira para salvar.")}</p>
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
