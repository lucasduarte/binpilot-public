"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useId, useState } from "react";
import { api } from "@/lib/terminal-api";
import { SettingsCard, useSettingsSection } from "./settings-group";
import {
  FILTER_STEPS,
  scannerFilterProblems,
  scannerFiltersSchema,
  stepFilter,
  type ScannerFilters,
} from "@/lib/scanner-filters";
/** Min/max pairs: empty or 0 is that side off. */
const RANGES = [
  ["Liquidez ($)", "minTvl", "maxTvl", "usd"],
  ["Idade da pool (h)", "minAgeHours", "maxAgeHours", "hours"],
  ["Taxa base (%)", "minFee", "maxFee", "fee"],
  ["MCap ($)", "minMcap", "maxMcap", "usd"],
] as const;
type StepKind = keyof typeof FILTER_STEPS;
/** − and + around a filter's field: they step
 * through round values; − from the first one turns the cut off. */
function Stepper({
  label,
  value,
  steps,
  onStep,
  children,
}: {
  label: string;
  value: number;
  steps: StepKind;
  onStep: (next: number) => void;
  children: React.ReactNode;
}) {
  return (
    <span className="scan-stepper">
      <button
        type="button"
        aria-label={uiText(`Menos: ${label}`)}
        disabled={!(value > 0)}
        onClick={() => onStep(stepFilter(value, FILTER_STEPS[steps], -1))}
      >
        −
      </button>
      {children}
      <button
        type="button"
        aria-label={uiText(`Mais: ${label}`)}
        onClick={() => onStep(stepFilter(value, FILTER_STEPS[steps], 1))}
      >
        +
      </button>
    </span>
  );
}
type RangeKey = (typeof RANGES)[number][1 | 2] | "minVolume1h" | "minOrganic";
import { SENTIMENT_SOURCE_ENDED } from "@/lib/sentiment-source";
import { volumeWindowLabel } from "@/lib/pool-volume";
import { POOL_QUALITY } from "@/lib/pool-quality";
import type { IntegrationSettings } from "@/lib/types";
export function ScannerFilterFields({
  value,
  onChange,
}: {
  value: ScannerFilters;
  onChange: (v: ScannerFilters) => void;
}) {
  const id = useId();
  const problems = scannerFilterProblems(value);
  const setNumber = (key: RangeKey, text: string) => {
    const parsed = scannerFiltersSchema.safeParse({
      ...value,
      [key]: text.trim() === "" ? 0 : Number(text),
    });
    if (parsed.success) onChange(parsed.data);
  };
  const shown = (n: number) => (n ? String(n) : "");
  // A step's value: 0 turns a "máximo" cut (null) off too.
  const put = (key: keyof ScannerFilters, next: number) => {
    const parsed = scannerFiltersSchema.safeParse({
      ...value,
      [key]:
        next === 0 && (key === "maxTop10" || key === "maxBundles")
          ? null
          : next,
    });
    if (parsed.success) onChange(parsed.data);
  };
  const stepsOf: Record<
    "minVolume" | "minFeeTvl" | "maxTop10" | "maxBundles" | "binStep",
    StepKind
  > = {
    minVolume: "usd",
    minFeeTvl: "feeTvl",
    maxTop10: "share",
    maxBundles: "share",
    binStep: "binStep",
  };
  const period = volumeWindowLabel(value.volumeWindow);
  const setOptional = (
    key: "minVolume" | "minFeeTvl" | "maxTop10" | "maxBundles" | "binStep",
    text: string,
  ) => {
    const parsed = scannerFiltersSchema.safeParse({
      ...value,
      [key]: text === "" && key.startsWith("max") ? null : Number(text),
    });
    if (parsed.success) onChange(parsed.data);
  };
  const optional = (
    key: "minVolume" | "minFeeTvl" | "maxTop10" | "maxBundles" | "binStep",
    label: string,
  ) => (
    <div className="scan-field" key={key}>
      <label htmlFor={`${id}-${key}`}>{uiText(label)}</label>
      <Stepper
        label={label}
        value={value[key] ?? 0}
        steps={stepsOf[key]}
        onStep={(next) => put(key, next)}
      >
        <input
          id={`${id}-${key}`}
          type="number"
          min="0"
          max={key.startsWith("max") ? 100 : undefined}
          step={key === "binStep" ? "1" : "any"}
          placeholder={
            key.startsWith("max") ? uiText("Sem corte") : uiText("Sem mínimo")
          }
          value={value[key] ?? ""}
          onChange={(e) => setOptional(key, e.target.value)}
        />
      </Stepper>
    </div>
  );
  const check = (
    key: "solOnly" | "feeInSolOnly" | "hideMajors" | "hideSuspicious",
    label: string,
    title?: string,
  ) => (
    <label className="scan-sol-filter" title={uiText(title)}>
      <input
        type="checkbox"
        checked={value[key]}
        onChange={(e) => onChange({ ...value, [key]: e.target.checked })}
      />{" "}
      {uiText(label)}
    </label>
  );
  const setting = (
    key: "depthCapitalSol" | "edgeWidthPercent",
    text: string,
  ) => {
    const parsed = scannerFiltersSchema.safeParse({
      ...value,
      [key]: Number(text),
    });
    if (parsed.success) onChange(parsed.data);
  };
  // The window is chosen on the page ("Período"); the cuts that use it say
  // which one.
  return (
    <div className="scan-filters">
      <fieldset className="scan-filter-group">
        <legend>{uiText("Mercado")}</legend>
        {optional("minVolume", `Volume mínimo em ${period} ($)`)}
        <div
          className="scan-field"
          title={uiText(
            "Vale junto com o volume mínimo do período escolhido na página.",
          )}
        >
          <label htmlFor={`${id}-minVolume1h`}>
            {uiText("Volume mínimo em 1h ($)")}
          </label>
          <Stepper
            label="Volume mínimo em 1h"
            value={value.minVolume1h}
            steps="usd"
            onStep={(next) => put("minVolume1h", next)}
          >
            <input
              id={`${id}-minVolume1h`}
              type="number"
              min="0"
              step="any"
              placeholder={uiText("Sem mínimo")}
              value={shown(value.minVolume1h)}
              onChange={(e) => setNumber("minVolume1h", e.target.value)}
            />
          </Stepper>
        </div>
        {optional("minFeeTvl", `Taxas/TVL mínimo em ${period} (%)`)}
        {optional("binStep", "Bin step (0 = todos)")}
        {RANGES.map(([label, min, max, steps]) => (
          <fieldset key={min} className="scan-range">
            <legend>{uiText(label)}</legend>
            <Stepper
              label={`${label} mínimo`}
              value={value[min]}
              steps={steps}
              onStep={(next) => put(min, next)}
            >
              <input
                type="number"
                min="0"
                step="any"
                aria-label={uiText(`${label} mínimo`)}
                placeholder={uiText("mín.")}
                value={shown(value[min])}
                onChange={(e) => setNumber(min, e.target.value)}
              />
            </Stepper>
            <span aria-hidden="true">–</span>
            <Stepper
              label={`${label} máximo`}
              value={value[max]}
              steps={steps}
              onStep={(next) => put(max, next)}
            >
              <input
                type="number"
                min="0"
                step="any"
                aria-label={uiText(`${label} máximo`)}
                placeholder={uiText("máx.")}
                value={shown(value[max])}
                onChange={(e) => setNumber(max, e.target.value)}
              />
            </Stepper>
          </fieldset>
        ))}
        {check("solOnly", "Pares com SOL")}
        {check(
          "feeInSolOnly",
          "Taxa só em SOL",
          "Pools que cobram toda a taxa em SOL: o que você ganha não depende do preço do token.",
        )}
        {check("hideMajors", "Ocultar pares entre majors")}
      </fieldset>
      <fieldset className="scan-filter-group">
        <legend>{uiText("Risco do token")}</legend>
        {optional("maxTop10", "Top 10 máximo (%)")}
        {optional("maxBundles", "Bundles iniciais máximo (%)")}
        <div
          className="scan-field"
          title={uiText(
            "Organic score da Jupiter: quanto das negociações vem de carteiras reais (0 a 100). Precisa da chave Jupiter.",
          )}
        >
          <label htmlFor={`${id}-minOrganic`}>
            {uiText("Organic score mínimo (0–100)")}
          </label>
          <Stepper
            label="Organic score mínimo"
            value={value.minOrganic}
            steps="share"
            onStep={(next) => put("minOrganic", next)}
          >
            <input
              id={`${id}-minOrganic`}
              type="number"
              min="0"
              max="100"
              step="1"
              placeholder={uiText("Sem mínimo")}
              value={shown(value.minOrganic)}
              onChange={(e) => setNumber("minOrganic", e.target.value)}
            />
          </Stepper>
        </div>
        {check(
          "hideSuspicious",
          "Ocultar pools suspeitas",
          `Oculta pools com taxas incoerentes com o volume, giro acima de ${POOL_QUALITY.washVolumeTvlRatio}× a liquidez em 24h com taxas abaixo do esperado ou organic score baixo, queda de ${POOL_QUALITY.tvlDrainPercent}% da liquidez desde o pico observado ou token com mint/freeze ativo ou delegado permanente (Token-2022). Giro alto sozinho não oculta, nem a falta de dado: pools com riscos do token não verificados (sem dados da Jupiter) continuam visíveis.`,
        )}
      </fieldset>
      <fieldset className="scan-filter-group">
        <legend>{uiText("Exibição")}</legend>
        <p className="scan-filter-note">
          {uiText(
            "Não escondem pools: só mudam as contas de profundidade e edge.",
          )}
        </p>
        <label
          title={uiText(
            "Usado na profundidade de liquidez: sua fatia da liquidez de compra se depositar esse valor abaixo do preço.",
          )}
        >
          {uiText("Seu capital na profundidade (SOL)")}
          <input
            type="number"
            min="0.01"
            step="any"
            value={value.depthCapitalSol}
            onChange={(e) => setting("depthCapitalSol", e.target.value)}
          />
        </label>
        <label
          title={uiText(
            "Largura total da faixa (W) usada no edge: 20 = ±10% do preço. Faixa mais estreita tem perda impermanente esperada maior (σ²/8W por dia).",
          )}
        >
          {uiText("Largura da faixa no edge (%)")}
          <input
            type="number"
            min="1"
            max="200"
            step="any"
            value={value.edgeWidthPercent}
            onChange={(e) => setting("edgeWidthPercent", e.target.value)}
          />
        </label>
      </fieldset>
      {problems.map((problem) => (
        <p key={problem} className="error-banner" role="alert">
          {uiText(problem)}
        </p>
      ))}
    </div>
  );
}
/** The keys of the scanner's integrations. Its filters are in the Scanner. */
export function ScannerSettings() {
  const [status, setStatus] = useState<IntegrationSettings>();
  const [twitter, setTwitter] = useState(""),
    [tracker, setTracker] = useState("");
  const [removeTwitter, setRemoveTwitter] = useState(false),
    [removeTracker, setRemoveTracker] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let done = false;
    api<IntegrationSettings>("settings")
      .then((v) => {
        if (!done) setStatus(v);
      })
      .catch(() => {
        if (!done) setMessage("Conecte uma carteira.");
      });
    return () => {
      done = true;
    };
  }, []);
  // Only what was typed or marked: a saved key is never sent back.
  const patch = {
    ...(removeTwitter
      ? { twitterApiKey: "" }
      : twitter.trim()
        ? { twitterApiKey: twitter.trim() }
        : {}),
    ...(removeTracker
      ? { trackerApiKey: "" }
      : tracker.trim()
        ? { trackerApiKey: tracker.trim() }
        : {}),
  };
  useSettingsSection({
    label: "Chaves do scanner",
    dirty: () => Object.keys(patch).length > 0,
    save: async () => {
      setMessage("");
      try {
        setStatus(await api<IntegrationSettings>("settings", patch));
        setTwitter("");
        setTracker("");
        setRemoveTwitter(false);
        setRemoveTracker(false);
        setMessage("Chaves salvas no servidor.");
      } catch (cause) {
        const text =
          cause instanceof Error ? cause.message : "Falha ao salvar.";
        setMessage(text);
        throw new Error(text);
      }
    },
  });
  return (
    <SettingsCard
      title={uiText("Chaves de integração")}
      className="scanner-settings"
    >
      <form
        className="connection-settings"
        onSubmit={(e) => e.preventDefault()}
      >
        <div className="scanner-api-key">
          {SENTIMENT_SOURCE_ENDED ? (
            <p>{uiText(SENTIMENT_SOURCE_ENDED)}</p>
          ) : (
            <label>
              {uiText("Chave twitterapi.io ·")}{" "}
              {status?.twitterConfigured
                ? uiText("configurada")
                : uiText("não configurada")}
              <input
                type="password"
                autoComplete="off"
                value={twitter}
                onChange={(e) => setTwitter(e.target.value)}
                placeholder={uiText("Cole para alterar")}
              />
            </label>
          )}
          {(!SENTIMENT_SOURCE_ENDED || status?.twitterConfigured) && (
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={removeTwitter}
                onChange={(e) => setRemoveTwitter(e.target.checked)}
              />{" "}
              {uiText("Remover chave Twitter")}
            </label>
          )}
        </div>
        <div className="scanner-api-key">
          <label>
            {uiText("Chave Solana Tracker ·")}{" "}
            {status?.trackerConfigured
              ? uiText("configurada")
              : uiText("não configurada")}
            <input
              type="password"
              autoComplete="off"
              value={tracker}
              onChange={(e) => setTracker(e.target.value)}
              placeholder={uiText("Holders e bundles")}
            />
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={removeTracker}
              onChange={(e) => setRemoveTracker(e.target.checked)}
            />{" "}
            {uiText("Remover chave Solana Tracker")}
          </label>
        </div>
        {message && <p role="status">{uiText(message)}</p>}
      </form>
    </SettingsCard>
  );
}
