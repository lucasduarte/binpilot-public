"use client";
import { uiText, uiLocale } from "@/lib/i18n";
import { Skeleton } from "./skeleton";

import { terminalFetch } from "@/lib/browser-key";
import { useEffect, useState } from "react";
import {
  ArrowClockwise,
  CaretRight,
  Copy,
  DownloadSimple,
  MagnifyingGlass,
  Pause,
  Play,
  TerminalWindow,
} from "@phosphor-icons/react";
import type { AuditCategory, AuditEvent, AuditLevel } from "@/lib/audit-model";

const categories: Partial<Record<AuditCategory, string>> = {
  operation: "Transações",
  automation: "Automações",
};
const levels: Record<AuditLevel, string> = {
  info: "Info",
  warning: "Aviso",
  error: "Erro",
};

export function AuditTerminal({
  wallet,
  hidden,
}: {
  wallet?: string;
  hidden: boolean;
}) {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [level, setLevel] = useState("");
  const [category, setCategory] = useState("");
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [before, setBefore] = useState<string>();
  const [next, setNext] = useState<string>();
  const [live, setLive] = useState(true);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  /** Reads in a row that failed: from the third the seal stops saying that
   * the page is live (one or two are no news at 3 s each). */
  const [misses, setMisses] = useState(0);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [updated, setUpdated] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => {
      setTerm(search);
      setBefore(undefined);
    }, 350);
    return () => clearTimeout(timer);
  }, [search]);
  const filters = new URLSearchParams();
  if (level) filters.set("level", level);
  if (category) filters.set("category", category);
  if (term) filters.set("search", term);
  const filterString = filters.toString();
  useEffect(() => {
    if (!wallet || hidden) {
      setEvents([]);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      setBusy(true);
      try {
        const params = new URLSearchParams(filterString);
        if (before) params.set("before", before);
        const response = await terminalFetch(`/api/terminal/audit?${params}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        const page = await response.json();
        if (!response.ok)
          throw new Error(page.error || "Falha ao consultar registros.");
        if (controller.signal.aborted) return;
        setEvents(page.events);
        setNext(page.nextCursor);
        setError(page.error || "");
        setLoaded(true);
        setMisses(0);
        setUpdated(new Date().toLocaleTimeString(uiLocale()));
      } catch (cause) {
        if (controller.signal.aborted) return;
        setMisses((n) => n + 1);
        setError(
          cause instanceof Error
            ? cause.message
            : "Falha ao consultar registros.",
        );
      } finally {
        if (!controller.signal.aborted) {
          setBusy(false);
          if (live && !before) timer = setTimeout(load, 3000);
        }
      }
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [wallet, hidden, filterString, before, live, revision]);
  async function download() {
    setExporting(true);
    setNotice("");
    try {
      const response = await terminalFetch(
        `/api/terminal/audit?${filterString}&format=ndjson`,
      );
      if (!response.ok)
        throw new Error("Não foi possível exportar os registros.");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `binpilot-auditoria-${new Date().toISOString().slice(0, 10)}.ndjson`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice("Histórico completo dos filtros exportado em NDJSON.");
    } catch (cause) {
      setNotice(
        cause instanceof Error ? cause.message : "Falha na exportação.",
      );
    } finally {
      setExporting(false);
    }
  }
  if (!wallet)
    return (
      <div className="panel audit-empty">
        <TerminalWindow size={32} />
        <h2>{uiText("Logs")}</h2>
        <p>{uiText("Cofre bloqueado.")}</p>
      </div>
    );
  if (hidden)
    return (
      <div className="panel audit-empty">
        <p>{uiText("Registros ocultos.")}</p>
      </div>
    );
  return (
    <section className="panel audit-terminal" aria-label={uiText("Logs")}>
      <div className="audit-toolbar">
        <div>
          <TerminalWindow size={22} />
          <strong>{uiText("Registro de eventos")}</strong>
          <span
            className={`audit-live ${live && !before ? (misses >= 3 ? "is-stuck" : "active") : ""}`}
            role="status"
          >
            {live && !before
              ? misses >= 3
                ? uiText("Sem resposta")
                : uiText("Ao vivo · 3s")
              : uiText("Histórico pausado")}
          </span>
        </div>
        <div>
          <button
            className="button small"
            onClick={() => {
              setLive(!live);
              setBefore(undefined);
            }}
          >
            {live ? <Pause size={16} /> : <Play size={16} />}
            {live ? uiText("Pausar tela") : uiText("Ao vivo")}
          </button>
          <button
            className="button small"
            disabled={busy}
            onClick={() => {
              setBefore(undefined);
              setRevision((r) => r + 1);
            }}
          >
            <ArrowClockwise size={16} /> {uiText("Atualizar")}
          </button>
          <button
            className="button small"
            disabled={!events.length}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(
                  events.map((e) => JSON.stringify(e)).join("\n"),
                );
                setNotice("Página copiada.");
              } catch {
                setNotice("Não foi possível acessar a área de transferência.");
              }
            }}
          >
            <Copy size={16} /> {uiText("Copiar página")}
          </button>
          <button
            className="button small action-blue"
            disabled={exporting}
            onClick={() => void download()}
          >
            <DownloadSimple size={16} />
            {exporting ? uiText("Exportando…") : uiText("Exportar histórico")}
          </button>
        </div>
      </div>
      <div className="audit-filters">
        <label>
          <MagnifyingGlass size={16} />
          <input
            aria-label={uiText("Buscar nos logs")}
            value={search}
            maxLength={150}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={uiText("Mensagem, operação, posição ou assinatura…")}
          />
        </label>
        <select
          aria-label={uiText("Nível do log")}
          value={level}
          onChange={(e) => {
            setLevel(e.target.value);
            setBefore(undefined);
          }}
        >
          <option value="">{uiText("Todos os níveis")}</option>
          {Object.entries(levels).map(([key, label]) => (
            <option key={key} value={key}>
              {uiText(label)}
            </option>
          ))}
        </select>
        <select
          aria-label={uiText("Categoria do log")}
          value={category}
          onChange={(e) => {
            setCategory(e.target.value);
            setBefore(undefined);
          }}
        >
          <option value="">{uiText("Todas as fontes")}</option>
          {Object.entries(categories).map(([key, label]) => (
            <option key={key} value={key}>
              {uiText(label)}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p className="error-banner" role="alert">
          {uiText(error)}
        </p>
      )}
      {notice && (
        <p className="audit-note" role="status">
          {uiText(notice)}
        </p>
      )}
      <div
        className="audit-console"
        aria-label={uiText("Eventos registrados")}
        aria-busy={busy}
      >
        {!events.length &&
          (loaded ? (
            <p className="audit-empty">{uiText("Nenhum evento.")}</p>
          ) : error ? (
            <p className="audit-empty">
              {uiText("Não consegui ler os registros.")}
            </p>
          ) : (
            <Skeleton label="Carregando registros…" count={6} />
          ))}
        {events.map((event) => (
          <details key={event.id} className={`audit-row audit-${event.level}`}>
            <summary>
              <time dateTime={event.timestamp}>
                {new Date(event.timestamp).toLocaleString(uiLocale())}
              </time>
              <span className="audit-level">{uiText(levels[event.level])}</span>
              <span className="audit-source">
                {uiText(categories[event.category])}
              </span>
              <span className="audit-message">{uiText(event.message)}</span>
              <CaretRight size={14} />
            </summary>
            <pre>{JSON.stringify(event, null, 2)}</pre>
          </details>
        ))}
      </div>
      <div className="audit-footer">
        <span>
          {uiText(events.length)}{" "}
          {uiText("eventos nesta página · mais recentes primeiro")}
          {updated ? uiText(` · atualizado ${updated}`) : ""}
        </span>
        <div>
          {before && (
            <button
              className="button small"
              onClick={() => setBefore(undefined)}
            >
              <ArrowClockwise size={15} /> {uiText("Mais recentes")}
            </button>
          )}
          <button
            className="button small"
            disabled={!next || busy}
            onClick={() => {
              setLive(false);
              setBefore(next);
            }}
          >
            {uiText("Eventos anteriores")} <CaretRight size={15} />
          </button>
        </div>
      </div>
    </section>
  );
}
