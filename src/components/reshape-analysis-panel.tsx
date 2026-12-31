"use client";
import { currentLanguage, uiText, uiLocale } from "@/lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { Sparkle } from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import type { ReshapeAnalysisRecord } from "@/lib/reshape-analysis";

type View = { record: ReshapeAnalysisRecord | null };

const stamp = (iso?: string) => {
  const date = new Date(iso ?? "");
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(uiLocale(), {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
};

/** Seconds since a moment, for the "analisando há 40 s" line. */
const since = (iso: string, now: number) =>
  Math.max(0, Math.round((now - Date.parse(iso)) / 1000));

/** "3 posições", "1 reshape", "— posições" while the count is not known. */
export const analysisCount = (
  value: number | undefined,
  one: string,
  many: string,
) =>
  value === undefined || !Number.isFinite(value)
    ? `— ${many}`
    : `${value} ${value === 1 ? one : many}`;

/** "Análise de reshape com Claude" (reshape-analysis.ts): one button asks
 * the engine to hand the reshape data to the Claude Code installed on this
 * computer; the answer is shown as plain text. Read every 3 s while it runs.
 * Never changes anything: an analysis only. */
export function ReshapeAnalysisPanel({ hidden }: { hidden: boolean }) {
  const [record, setRecord] = useState<ReshapeAnalysisRecord | null>(null);
  /** The saved analysis was asked for: "none yet" is an answer. */
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const alive = useRef(true);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const view = await api<View>("reshape-analysis", undefined, signal);
      if (alive.current) {
        setRecord(view.record);
        setLoaded(true);
        setError("");
      }
    } catch (e) {
      if (alive.current && !signal?.aborted)
        setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      alive.current = false;
      controller.abort();
    };
  }, [load]);

  const running = record?.status === "running";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      void load();
    }, 3_000);
    return () => clearInterval(timer);
  }, [running, load]);

  const start = async () => {
    setStarting(true);
    setError("");
    try {
      const view = await api<View>("reshape-analysis", {
        language: currentLanguage(),
      });
      setRecord(view.record);
      setNow(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  return (
    <section className="panel reshape-analysis" data-testid="reshape-analysis">
      <div className="section-heading">
        <div>
          <h2>{uiText("Análise de reshape com Claude")}</h2>
          <small>
            {uiText(
              "O Claude deste computador lê seus reshapes dos últimos 30 dias, o resultado das posições e a simulação de gatilhos, e diz qual % de movimento entre reshapes está compensando. Só analisa: não muda nada.",
            )}
          </small>
        </div>
        <button
          className="button small"
          disabled={running || starting}
          onClick={() => void start()}
        >
          <Sparkle size={16} />{" "}
          {running
            ? uiText("Analisando…")
            : starting
              ? uiText("Iniciando…")
              : uiText("Analisar com Claude")}
        </button>
      </div>
      {error && (
        <p className="reshape-analysis-note negative" role="alert">
          {uiText(error)}
        </p>
      )}
      {running && record && (
        <p className="reshape-analysis-note" role="status">
          {uiText("Analisando há")} {uiText(since(record.startedAt, now))}{" "}
          {uiText(
            "s. Costuma levar de 1 a 3 min (primeiro a simulação, depois o Claude).",
          )}
        </p>
      )}
      {record?.status === "failed" && (
        <p className="reshape-analysis-note negative" role="alert">
          {uiText(record.error || "A análise falhou.")}
        </p>
      )}
      {record?.status === "done" && record.text && (
        <>
          <div className="reshape-analysis-text">
            {hidden ? uiText("Oculto no modo privado.") : record.text}
          </div>
          <p className="reshape-analysis-note">
            {uiText("Feita em")} {uiText(stamp(record.finishedAt))}{" "}
            {uiText("com")}{" "}
            {uiText(analysisCount(record.positions, "posição", "posições"))}{" "}
            {uiText("e")}{" "}
            {uiText(analysisCount(record.reshapes, "reshape", "reshapes"))}
            {uiText(". Análise dos seus dados, não garantia de resultado.")}
          </p>
        </>
      )}
      {!record && !error && (
        <p className="reshape-analysis-note">
          {loaded
            ? uiText("Nenhuma análise feita ainda.")
            : uiText("Lendo a última análise…")}
        </p>
      )}
    </section>
  );
}
